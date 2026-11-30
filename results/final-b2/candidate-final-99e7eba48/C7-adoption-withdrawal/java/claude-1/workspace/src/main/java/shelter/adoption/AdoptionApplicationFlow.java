package shelter.adoption;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;
import java.util.List;
import java.util.function.Supplier;
import shelter.adoption.Dtos.*;

/**
 * One adoption application. Flow ID = application number.
 *
 * Lifecycle: home visit (its own top-level HomeVisitFlow) -> counselor decision.
 * Status values: AWAITING_VISIT, AWAITING_COUNSELOR, APPROVED, DECLINED, WITHDRAWN.
 *
 * The status Attribute is the single source of "has it been decided". Every writer of it (the
 * withdraw and decision RPCs, and the Steps that close the application) holds the same lock, so
 * whichever commits first decides, and a withdrawal that finds a final status changes nothing.
 * A Step that sees WITHDRAWN always takes the withdrawal path, so a withdrawal that is pending
 * together with a visit result or a counselor decision wins.
 */
public class AdoptionApplicationFlow implements Flow<ApplicationRequest> {
    public static final String AWAITING_VISIT = "AWAITING_VISIT";
    public static final String AWAITING_COUNSELOR = "AWAITING_COUNSELOR";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    /** How often an application re-reads its visit when no report arrived (visit stopped or report lost). */
    private static final Duration VISIT_RECONCILE_INTERVAL = Duration.ofHours(6);
    private static final String STATUS_LOCK = "application-status";

    public final Attribute<String> status = Attribute.define(
            STATUS_LOCK, String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<ApplicationRequest> applicationRequest =
            Attribute.define("application-request", ApplicationRequest.class);
    public final Attribute<String> visitNumber = Attribute.define("visit-number", String.class);
    public final Attribute<String> visitOutcome = Attribute.define("application-visit-outcome", String.class);
    /** Set only when a withdrawal actually stopped a visit that was still going. */
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);
    public final Attribute<String> closingReason = Attribute.define("closing-reason", String.class);
    public final Attribute<String> counselor = Attribute.define("counselor", String.class);

    public final Channel<VisitReport> visitReports = Channel.define("visit-reports", VisitReport.class);
    public final Channel<String> withdrawals = Channel.define("withdrawals", String.class);
    public final Channel<CounselorDecision> counselorDecisions =
            Channel.define("counselor-decisions", CounselorDecision.class);

    private final Supplier<Client> client;
    private final Supplier<HomeVisitFlow> homeVisitFlow;
    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final AwaitVisitResult awaitVisitResult = new AwaitVisitResult();
    private final AwaitCounselorDecision awaitCounselorDecision = new AwaitCounselorDecision();
    private final WithdrawApplication withdrawApplication = new WithdrawApplication();

    public AdoptionApplicationFlow(Supplier<Client> client, Supplier<HomeVisitFlow> homeVisitFlow) {
        this.client = client;
        this.homeVisitFlow = homeVisitFlow;
    }

    public static String visitNumberFor(String applicationNumber) {
        return "HV-" + applicationNumber;
    }

    private static boolean isFinal(String s) {
        return APPROVED.equals(s) || DECLINED.equals(s) || WITHDRAWN.equals(s);
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(startHomeVisit)
                .otherSteps(awaitVisitResult, awaitCounselorDecision, withdrawApplication);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, applicationRequest, visitNumber, visitOutcome, stoppedVisitNumber,
                closingReason, counselor, visitReports, withdrawals, counselorDecisions);
    }

    // ---- RPCs: the only external write path ----

    /** Called by the home visit when it ends. Only publishes; the waiting Step decides. */
    @RPC
    public void reportVisitOutcome(Context context, VisitReport report) {
        visitReports.publish(context, report);
    }

    /** The applicant withdraws. Accepted until the counselor has decided; afterwards changes nothing. */
    @RPC(lockAttributes = {STATUS_LOCK})
    public RPCResult<ActionResult> withdrawApplication(Context context, String reason) {
        String current = status.get(context);
        if (isFinal(current)) {
            return RPCResult.of(new ActionResult("NO_CHANGE", current));
        }
        status.set(context, WITHDRAWN);
        closingReason.set(context, reason == null || reason.isBlank() ? "withdrawn by applicant" : reason);
        withdrawals.publish(context, closingReason.get(context));
        return RPCResult.of(new ActionResult("ACCEPTED", WITHDRAWN));
    }

    /** The adoption counselor approves or declines, only after a passed visit. */
    @RPC(lockAttributes = {STATUS_LOCK})
    public RPCResult<ActionResult> decideApplication(Context context, CounselorDecision decision) {
        String current = status.get(context);
        if (!AWAITING_COUNSELOR.equals(current)) {
            return RPCResult.of(new ActionResult("NOT_ACCEPTED", current));
        }
        String decided = decision.approve() ? APPROVED : DECLINED;
        status.set(context, decided);
        counselor.set(context, decision.counselor());
        closingReason.set(context, decision.note() == null ? "decided by counselor" : decision.note());
        counselorDecisions.publish(context, decision);
        return RPCResult.of(new ActionResult("ACCEPTED", decided));
    }

    // ---- Steps ----

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Set the initial status and start the home visit under its own visit number."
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
                    .addExecuteLock(AttributeLock.of(status))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            applicationRequest.set(context, request);
            if (WITHDRAWN.equals(status.get(context))) {
                // Withdrawn before the visit was requested: no visit, so no visitor is sent.
                return StepDecision.goTo(WithdrawApplication.class, request);
            }
            String visit = visitNumberFor(request.applicationNumber());
            homeVisitFlow.get().startVisit(client.get(),
                    new VisitRequest(visit, request.applicationNumber(), request.applicant(), request.animal()));
            visitNumber.set(context, visit);
            status.set(context, AWAITING_VISIT);
            return StepDecision.goTo(AwaitVisitResult.class, new VisitRef(visit));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait for the visit report or a withdrawal; a withdrawal wins; re-read the visit if no report comes."
    final class AwaitVisitResult implements Step<VisitRef> {
        @Override
        public Class<VisitRef> getInputType() {
            return VisitRef.class;
        }

        @Override
        public Wait waitFor(Context context, VisitRef visit) {
            // Withdrawal is declared first: if several are ready, it wins.
            return Wait.anyOf(
                    withdrawals.forOne(),
                    visitReports.forOne(),
                    Timer.byDuration(VISIT_RECONCILE_INTERVAL, "visit-reconcile"));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .addExecuteLock(AttributeLock.of(status))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, VisitRef visit) {
            ApplicationRequest request = applicationRequest.get(context);
            if (WITHDRAWN.equals(status.get(context))) {
                return StepDecision.goTo(WithdrawApplication.class, request);
            }
            String outcome = null;
            for (VisitReport report : visitReports.getConditionResults(context)) {
                if (visit.visitNumber().equals(report.visitNumber())) {
                    outcome = report.outcome();
                }
            }
            if (outcome == null) {
                outcome = reconcileVisit(visit.visitNumber());
                if (outcome == null) {
                    return StepDecision.goTo(AwaitVisitResult.class, visit); // still going: wait again
                }
            }
            visitOutcome.set(context, outcome);
            if ("PASSED".equals(outcome)) {
                status.set(context, AWAITING_COUNSELOR);
                return StepDecision.goTo(AwaitCounselorDecision.class, request);
            }
            status.set(context, DECLINED);
            closingReason.set(context, "home visit " + outcome);
            return StepDecision.gracefulComplete(
                    new ApplicationOutcome(request.applicationNumber(), DECLINED));
        }

        /**
         * Reads the visit directly. Null while it is still running. A visit that closed without
         * an outcome (stopped by the visit team, or failed) counts as not passed.
         */
        private String reconcileVisit(String visit) {
            Client c = client.get();
            HomeVisitFlow visitFlow = homeVisitFlow.get();
            FlowInfo info;
            try {
                info = c.describeFlow(visit);
            } catch (FlowNotFoundException missing) {
                return "UNAVAILABLE";
            }
            if (info.getStatus() == FlowStatus.RUNNING) {
                return null;
            }
            try {
                return c.getAttributes(visit, visitFlow.visitOutcome).get(visitFlow.visitOutcome)
                        .orElse("STOPPED");
            } catch (FlowNotFoundException missing) {
                return "UNAVAILABLE";
            }
        }
    }

    // dex:group group-id:decision group-label:"Counselor decision"
    // dex:explanation text:"Wait for the counselor decision or a withdrawal; a withdrawal wins; close with the decided status."
    final class AwaitCounselorDecision implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public Wait waitFor(Context context, ApplicationRequest request) {
            return Wait.anyOf(withdrawals.forOne(), counselorDecisions.forOne());
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(status))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            String current = status.get(context);
            if (WITHDRAWN.equals(current)) {
                return StepDecision.goTo(WithdrawApplication.class, request);
            }
            // The decision RPC already set the final status under the same lock.
            return StepDecision.gracefulComplete(new ApplicationOutcome(request.applicationNumber(), current));
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop the home visit if it is still going, record its number, and close as withdrawn."
    final class WithdrawApplication implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(10).build())
                    .addExecuteLock(AttributeLock.of(status))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            String visit = visitNumber.get(context);
            if (visit != null && stopVisit(visit)) {
                stoppedVisitNumber.set(context, visit);
            }
            status.set(context, WITHDRAWN);
            return StepDecision.gracefulComplete(new ApplicationOutcome(request.applicationNumber(), WITHDRAWN));
        }

        /** True when this withdrawal stopped the visit. A visit that already ended is not "stopped". */
        private boolean stopVisit(String visit) {
            Client c = client.get();
            try {
                c.stopFlow(visit, new StopFlowOptions(StopType.CANCEL, "application withdrawn"));
                return true;
            } catch (FlowClosingException closing) {
                return true; // someone is already stopping it
            } catch (FlowNotFoundException missing) {
                return false;
            } catch (FlowNotActiveOrNotFoundException notActive) {
                // Ended already, or an earlier attempt of this Step stopped it (it then shows as canceled).
                try {
                    return c.describeFlow(visit).getStatus() == FlowStatus.CANCELED;
                } catch (FlowNotFoundException missing) {
                    return false;
                }
            }
        }
    }
}
