package com.shelter.adoption;

import com.shelter.adoption.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.time.Duration;
import java.util.function.Supplier;

/**
 * One adoption application (Flow ID = application number). Home visit first, then the counselor's decision;
 * the applicant may withdraw until the counselor has decided, and a withdrawal always wins.
 *
 * Status changes that race (visit result, counselor decision, withdrawal) are serialized by one Attribute lock
 * on the status; no external call runs under that lock.
 */
public class AdoptionApplicationFlow implements Flow<AdoptionRequest> {
    public static final String VISIT_IN_PROGRESS = "VISIT_IN_PROGRESS";
    public static final String AWAITING_DECISION = "AWAITING_DECISION";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    static final String STATUS_NAME = "application-status";

    public final Attribute<String> status = Attribute.define(STATUS_NAME, String.class);
    public final Attribute<String> applicant = Attribute.define("applicant", String.class);
    public final Attribute<String> animal = Attribute.define("animal", String.class);
    public final Attribute<String> visitNumber = Attribute.define("visit-number", String.class);
    public final Attribute<String> visitResult = Attribute.define("visit-result", String.class);
    public final Attribute<String> declineReason = Attribute.define("decline-reason", String.class);
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);
    public final Attribute<String> counselor = Attribute.define("counselor", String.class);
    public final Channel<Decision> decisions = Channel.define("counselor-decisions", Decision.class);

    private final Supplier<Client> client;
    private final HomeVisitFlow homeVisits;
    private final VisitServiceClient visitService;

    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final RecordVisitResult recordVisitResult = new RecordVisitResult();
    private final AwaitDecision awaitDecision = new AwaitDecision();
    private final Withdraw withdraw = new Withdraw();

    public AdoptionApplicationFlow(Supplier<Client> client, HomeVisitFlow homeVisits, VisitServiceClient visitService) {
        this.client = client;
        this.homeVisits = homeVisits;
        this.visitService = visitService;
    }

    public static String visitNumberFor(String applicationNumber) {
        return "HV-" + applicationNumber;
    }

    public StartFlowOptions startOptions(AdoptionRequest request) {
        return StartFlowOptions.newBuilder()
                .requestId("application:" + request.applicationNumber())
                .ignoreAlreadyStarted(true)
                .addAttribute(status, VISIT_IN_PROGRESS)
                .addAttribute(applicant, request.applicant())
                .addAttribute(animal, request.animal())
                .addAttribute(visitNumber, visitNumberFor(request.applicationNumber()))
                .build();
    }

    @Override
    public StepList<AdoptionRequest> getSteps() {
        return StepList.startStep(startHomeVisit).otherSteps(awaitVisit, recordVisitResult, awaitDecision, withdraw);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, applicant, animal, visitNumber, visitResult, declineReason,
                stoppedVisitNumber, counselor, decisions);
    }

    private static boolean closedForWithdrawal(String s) {
        return APPROVED.equals(s) || DECLINED.equals(s) || WITHDRAWN.equals(s);
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Start the home visit job for this application under its own visit number."
    final class StartHomeVisit implements Step<AdoptionRequest> {
        @Override
        public Class<AdoptionRequest> getInputType() {
            return AdoptionRequest.class;
        }

        @Override
        public StepDecision execute(Context context, AdoptionRequest request) {
            String visit = visitNumberFor(request.applicationNumber());
            HomeVisitRequest visitRequest = new HomeVisitRequest(
                    visit, request.applicationNumber(), request.applicant(), request.animal());
            try {
                client.get().startFlow(homeVisits, visit, visitRequest,
                        homeVisits.startOptions(visitRequest, "application-visit:" + request.applicationNumber()));
            } catch (FlowAlreadyStartedException alreadyStarted) {
                // Someone else started this visit number: ours only if it was started for this application.
                String owner = client.get().getAttributes(visit, homeVisits.applicationNumber)
                        .get(homeVisits.applicationNumber).orElse(null);
                if (!request.applicationNumber().equals(owner)) {
                    return StepDecision.forceFail("visit number " + visit + " belongs to another booking");
                }
            }
            return StepDecision.goTo(AwaitVisit.class, new VisitWatch(request.applicationNumber(), 0));
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Watch the home visit job until it has ended, then record its result."
    final class AwaitVisit implements Step<VisitWatch> {
        @Override
        public Class<VisitWatch> getInputType() {
            return VisitWatch.class;
        }

        @Override
        public Wait waitFor(Context context, VisitWatch watch) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(HomeVisitFlow.pollSeconds(watch.round(), 30))));
        }

        @Override
        public StepDecision execute(Context context, VisitWatch watch) {
            String visit = visitNumberFor(watch.applicationNumber());
            Client c = client.get();
            FlowInfo info = c.describeFlow(visit);
            String result;
            switch (info.getStatus()) {
                case RUNNING:
                    return StepDecision.goTo(AwaitVisit.class, new VisitWatch(watch.applicationNumber(), watch.round() + 1));
                case COMPLETED:
                    result = c.getAttributes(visit, homeVisits.visitStatus).get(homeVisits.visitStatus)
                            .orElse("UNKNOWN");
                    break;
                default:
                    // Failed, canceled or terminated without a result: the visit will not pass.
                    result = "STOPPED";
            }
            return StepDecision.goTo(RecordVisitResult.class, new VisitOutcome(watch.applicationNumber(), result));
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Record the visit result unless the applicant has already withdrawn."
    final class RecordVisitResult implements Step<VisitOutcome> {
        @Override
        public Class<VisitOutcome> getInputType() {
            return VisitOutcome.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build();
        }

        @Override
        public StepDecision execute(Context context, VisitOutcome outcome) {
            if (!VISIT_IN_PROGRESS.equals(status.get(context))) {
                return StepDecision.deadEnd(); // withdrawal won
            }
            visitResult.set(context, outcome.visitResult());
            if (HomeVisitFlow.PASS.equals(outcome.visitResult())) {
                status.set(context, AWAITING_DECISION);
                return StepDecision.goTo(AwaitDecision.class, outcome.applicationNumber());
            }
            status.set(context, DECLINED);
            declineReason.set(context, "home visit " + outcome.visitResult().toLowerCase());
            return StepDecision.forceComplete(DECLINED);
        }
    }

    // dex:group group-id:decision group-label:"Counselor decision"
    // dex:explanation text:"Wait for the adoption counselor to approve or decline."
    final class AwaitDecision implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String applicationNumber) {
            return Wait.until(decisions.forOne());
        }

        @Override
        public StepDecision execute(Context context, String applicationNumber) {
            // The decide RPC already recorded the status under the lock.
            return StepDecision.forceComplete(status.get(context));
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop the home visit so no visitor is sent, record which visit was stopped, and close."
    final class Withdraw implements Step<WithdrawTask> {
        @Override
        public Class<WithdrawTask> getInputType() {
            return WithdrawTask.class;
        }

        @Override
        public StepDecision execute(Context context, WithdrawTask task) {
            String visit = visitNumberFor(task.applicationNumber());
            if (task.stopVisit()) {
                Client c = client.get();
                try {
                    HomeVisitFlow stub = c.newRpcStub(HomeVisitFlow.class, visit);
                    c.invokeRPC(stub::stopVisit, new VisitStop("WITHDRAWN"));
                } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException | FlowClosingException ended) {
                    // not started yet, or already ended
                }
                try {
                    // Also cancel at the service itself: covers a visit job that has not booked yet, so a
                    // late booking is cancelled as it arrives. Repeating it changes nothing.
                    visitService.cancel(visit);
                } catch (IOException e) {
                    throw new IllegalStateException(e);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return StepDecision.deadEnd();
                }
                stoppedVisitNumber.set(context, visit);
            }
            return StepDecision.forceComplete(WITHDRAWN);
        }
    }

    /** Counselor decision. Only valid once the visit passed and before a withdrawal. */
    @RPC(lockAttributes = {STATUS_NAME})
    public RPCResult<DecisionResult> decide(Context context, Decision decision) {
        String current = status.get(context);
        if (!AWAITING_DECISION.equals(current)) {
            return RPCResult.of(new DecisionResult("REJECTED", current));
        }
        String next = decision.approve() ? APPROVED : DECLINED;
        status.set(context, next);
        if (!decision.approve()) {
            declineReason.set(context, "declined by counselor");
        }
        if (decision.counselor() != null) {
            counselor.set(context, decision.counselor());
        }
        decisions.publish(context, decision);
        return RPCResult.of(new DecisionResult("ACCEPTED", next));
    }

    /** Applicant withdrawal. Wins over any visit result or decision not yet committed. */
    @RPC(lockAttributes = {STATUS_NAME})
    public RPCResult<WithdrawalResult> withdraw(Context context, String applicationNumber) {
        String current = status.get(context);
        if (closedForWithdrawal(current)) {
            return RPCResult.of(new WithdrawalResult("NO_CHANGE", current));
        }
        boolean visitStillGoing = current == null || VISIT_IN_PROGRESS.equals(current);
        status.set(context, WITHDRAWN);
        return RPCResult.of(new WithdrawalResult("WITHDRAWN", WITHDRAWN),
                        StepMovement.of(Withdraw.class, new WithdrawTask(applicationNumber, visitStillGoing)))
                .withCancelingSteps(StartHomeVisit.class, AwaitVisit.class, RecordVisitResult.class,
                        AwaitDecision.class);
    }

    @RPC
    public RPCResult<String> getApplicationStatus(Context context) {
        return RPCResult.of(status.get(context));
    }
}
