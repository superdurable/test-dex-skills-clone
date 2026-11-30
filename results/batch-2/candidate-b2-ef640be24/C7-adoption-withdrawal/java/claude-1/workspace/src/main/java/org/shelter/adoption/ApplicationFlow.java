package org.shelter.adoption;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import java.time.Duration;
import java.util.function.Supplier;

/**
 * One adoption application. Flow ID: "application-" + application number.
 * Output (final status): APPROVED, DECLINED or WITHDRAWN.
 *
 * The home visit is its own top-level Flow (HomeVisitFlow), started from here by visit number
 * "visit-" + application number. Withdrawal is always listed first in every wait, so it wins
 * when it arrives together with a visit result or a counselor decision.
 */
public class ApplicationFlow implements Flow<ApplicationFlow.ApplicationRequest> {
    public static final String AWAITING_VISIT = "AWAITING_HOME_VISIT";
    public static final String AWAITING_COUNSELOR = "AWAITING_COUNSELOR_DECISION";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    public record ApplicationRequest(String applicationNumber, String applicant, String animal) {}

    public record CounselorDecision(boolean approve, String counselor, String note) {}

    public record ApplicationState(String applicationNumber, String applicant, String animal, String status,
                                   String visitNumber, String visitResult, String stoppedVisitNumber) {}

    public static String visitNumberFor(String applicationNumber) {
        return "visit-" + applicationNumber;
    }

    public final Attribute<String> applicationNumber = Attribute.define("application-number", String.class);
    public final Attribute<String> applicant = Attribute.define("applicant", String.class);
    public final Attribute<String> animal = Attribute.define("animal", String.class);
    public final Attribute<String> status = Attribute.define("application-status", String.class);
    public final Attribute<String> visitNumber = Attribute.define("visit-number", String.class);
    public final Attribute<String> visitResult = Attribute.define("visit-result", String.class);
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);

    public final Channel<String> withdrawals = Channel.define("withdrawals", String.class);
    public final Channel<String> visitResults = Channel.define("visit-results", String.class);
    public final Channel<CounselorDecision> counselorDecisions =
            Channel.define("counselor-decisions", CounselorDecision.class);

    private final Supplier<Client> client;
    private final HomeVisitFlow homeVisitFlow;
    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final WatchHomeVisit watchHomeVisit = new WatchHomeVisit();
    private final AwaitVisitResult awaitVisitResult = new AwaitVisitResult();
    private final AwaitCounselorDecision awaitCounselorDecision = new AwaitCounselorDecision();
    private final WithdrawApplication withdrawApplication = new WithdrawApplication();

    /** The Client is supplied lazily because it is built from the Registry that holds this Flow. */
    public ApplicationFlow(Supplier<Client> client, HomeVisitFlow homeVisitFlow) {
        this.client = client;
        this.homeVisitFlow = homeVisitFlow;
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(startHomeVisit)
                .otherSteps(watchHomeVisit, awaitVisitResult, awaitCounselorDecision, withdrawApplication);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(applicationNumber, applicant, animal, status, visitNumber, visitResult,
                stoppedVisitNumber, withdrawals, visitResults, counselorDecisions);
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Start the home visit for this application and begin waiting for its result."
    final class StartHomeVisit implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            String visit = visitNumberFor(request.applicationNumber());
            // Idempotent start: the visit number is the Flow ID and the request ID.
            client.get().startFlow(homeVisitFlow, visit,
                    new HomeVisitFlow.VisitRequest(request.applicant(), request.animal(),
                            request.applicationNumber()),
                    StartFlowOptions.newBuilder()
                            .requestId(visit)
                            .ignoreAlreadyStarted(true)
                            .idReusePolicy(IdReusePolicy.DISALLOW)
                            .build());
            applicationNumber.set(context, request.applicationNumber());
            applicant.set(context, request.applicant());
            animal.set(context, request.animal());
            visitNumber.set(context, visit);
            status.set(context, AWAITING_VISIT);
            return StepDecision.goToMany(
                    StepMovement.of(WatchHomeVisit.class, visit),
                    StepMovement.of(AwaitVisitResult.class, visit));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Follow the home visit Flow and hand its end result to this application."
    final class WatchHomeVisit implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(HomeVisitFlow.VISIT_DEADLINE.plusDays(2))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String visit) {
            while (!context.isCancellationRequested()) {
                try {
                    FlowResult result = client.get().waitForFlow(visit, Duration.ofSeconds(30));
                    String outcome = result.getStatus() == FlowStatus.COMPLETED
                            ? result.getSingleOutput(String.class) : "NOT_COMPLETED";
                    visitResults.publish(context, outcome);
                    return StepDecision.deadEnd();
                } catch (LongPollTimeoutException | RequestTimeoutException stillRunning) {
                    context.recordHeartbeat(0);
                } catch (FlowNotFoundException missing) {
                    visitResults.publish(context, "NOT_COMPLETED");
                    return StepDecision.deadEnd();
                }
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait for the visit result or a withdrawal, then send a passed visit to the counselor."
    final class AwaitVisitResult implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String visit) {
            return Wait.anyOf(withdrawals.forOne(), visitResults.forOne());
        }

        @Override
        public StepDecision execute(Context context, String visit) {
            if (!withdrawals.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(WithdrawApplication.class, visit);
            }
            String result = visitResults.getConditionResults(context).get(0);
            visitResult.set(context, result);
            if ("PASSED".equals(result)) {
                status.set(context, AWAITING_COUNSELOR);
                return StepDecision.goTo(AwaitCounselorDecision.class, visit);
            }
            status.set(context, DECLINED);
            return StepDecision.forceComplete(DECLINED);
        }
    }

    // dex:group group-id:decision group-label:"Counselor decision"
    // dex:explanation text:"Wait for the counselor to approve or decline, unless the applicant withdraws first."
    final class AwaitCounselorDecision implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String visit) {
            return Wait.anyOf(withdrawals.forOne(), counselorDecisions.forOne());
        }

        @Override
        public StepDecision execute(Context context, String visit) {
            if (!withdrawals.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(WithdrawApplication.class, visit);
            }
            CounselorDecision decision = counselorDecisions.getConditionResults(context).get(0);
            String finalStatus = decision.approve() ? APPROVED : DECLINED;
            status.set(context, finalStatus);
            return StepDecision.forceComplete(finalStatus);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop the home visit if it is still going and close the application as withdrawn."
    final class WithdrawApplication implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String visit) {
            Client dex = client.get();
            try {
                dex.stopFlow(visit); // cancel: no visitor is sent after this
            } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException ended) {
                // The visit already ended (or a retry of this Step already stopped it).
            }
            // Decide from the visit's own state, so a retry after the stop still records it.
            if (dex.describeFlow(visit).getStatus() == FlowStatus.CANCELED) {
                stoppedVisitNumber.set(context, visit);
            }
            status.set(context, WITHDRAWN);
            return StepDecision.forceComplete(WITHDRAWN);
        }
    }

    /** Withdrawal: allowed until the counselor has decided; a closed application ignores it. */
    @RPC
    public RPCResult<String> withdrawApplication(Context context, String reason) {
        withdrawals.publish(context, reason == null ? "" : reason);
        return RPCResult.of("WITHDRAWAL_RECORDED");
    }

    @RPC
    public RPCResult<String> approveApplication(Context context, CounselorDecision decision) {
        return decide(context, new CounselorDecision(true, decision.counselor(), decision.note()));
    }

    @RPC
    public RPCResult<String> declineApplication(Context context, CounselorDecision decision) {
        return decide(context, new CounselorDecision(false, decision.counselor(), decision.note()));
    }

    private RPCResult<String> decide(Context context, CounselorDecision decision) {
        if (!AWAITING_COUNSELOR.equals(status.get(context))) {
            return RPCResult.of("NOT_AWAITING_DECISION");
        }
        counselorDecisions.publish(context, decision);
        return RPCResult.of("DECISION_RECORDED");
    }

    @RPC
    public RPCResult<ApplicationState> getApplicationState(Context context) {
        return RPCResult.of(new ApplicationState(applicationNumber.get(context), applicant.get(context),
                animal.get(context), status.get(context), visitNumber.get(context), visitResult.get(context),
                stoppedVisitNumber.get(context)));
    }
}
