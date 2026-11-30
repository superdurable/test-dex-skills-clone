package shelter;

import io.superdurable.dex.*;
import java.time.Duration;

public class AdoptionApplicationFlow implements Flow<AdoptionApplicationFlow.Application> {
    public record Application(String applicationNumber, String applicant, String animal) {
        HomeVisitFlow.Visit visit() {
            return new HomeVisitFlow.Visit("HV-" + applicationNumber, applicationNumber, applicant, animal);
        }
    }
    public enum Phase { HOME_VISIT, COUNSELOR_REVIEW, DECISION_PENDING, APPROVED, DECLINED, WITHDRAWN }
    public enum Decision { APPROVE, DECLINE }
    public enum Action { ACCEPTED, TOO_EARLY, ALREADY_DECIDED, WITHDRAWN, CONFLICT }
    public enum Cleanup { PENDING, STOPPED, ALREADY_ENDED, NO_VISIT, UNCONFIRMED }
    public record State(Phase phase, String visitOutcome, Decision proposedDecision,
                        Cleanup withdrawalCleanup, String stoppedVisitNumber) {}

    final Attribute<Application> application = Attribute.define("application", Application.class);
    final Attribute<State> state = Attribute.define("application-state", State.class);
    final Attribute<VisitRuns.Claim> visit = Attribute.define("claimed-visit", VisitRuns.Claim.class);
    private final Channel<Decision> decisions = Channel.define("counselor-decisions", Decision.class);
    private final VisitRuns visits;

    private final LaunchVisit launchVisit = new LaunchVisit();
    private final RouteAfterLaunch routeAfterLaunch = new RouteAfterLaunch();
    private final ObserveVisit observeVisit = new ObserveVisit();
    private final RecordVisitOutcome recordVisitOutcome = new RecordVisitOutcome();
    private final AwaitCounselor awaitCounselor = new AwaitCounselor();
    private final SettleDecision settleDecision = new SettleDecision();
    private final WithdrawVisit withdrawVisit = new WithdrawVisit();
    private final RequestVisitCancellation requestVisitCancellation = new RequestVisitCancellation();
    private final AwaitVisitCancellation awaitVisitCancellation = new AwaitVisitCancellation();
    private final RecordUnconfirmedCleanup recordUnconfirmedCleanup = new RecordUnconfirmedCleanup();

    AdoptionApplicationFlow(VisitRuns visits) {
        this.visits = visits;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(application, state, visit, decisions);
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(launchVisit).otherSteps(routeAfterLaunch, observeVisit, recordVisitOutcome,
                awaitCounselor, settleDecision, withdrawVisit, requestVisitCancellation, awaitVisitCancellation,
                recordUnconfirmedCleanup);
    }

    StartFlowOptions startOptions(Application input, String requestId) {
        return StartFlowOptions.newBuilder().ignoreAlreadyStarted(true).requestId(requestId)
                .addAttribute(application, input)
                .addAttribute(state, new State(Phase.HOME_VISIT, null, null, null, null)).build();
    }

    @RPC(lockAttributes = "application-state")
    public RPCResult<Action> decide(Context context, Decision decision) {
        State current = state.get(context);
        return switch (current.phase()) {
            case HOME_VISIT -> RPCResult.of(Action.TOO_EARLY);
            case WITHDRAWN -> RPCResult.of(Action.WITHDRAWN);
            case APPROVED, DECLINED -> RPCResult.of(Action.ALREADY_DECIDED);
            case DECISION_PENDING -> {
                if (!"PASS".equals(current.visitOutcome())) yield RPCResult.of(Action.TOO_EARLY);
                yield RPCResult.of(current.proposedDecision() == decision ? Action.ACCEPTED : Action.CONFLICT);
            }
            case COUNSELOR_REVIEW -> {
                state.set(context, new State(Phase.DECISION_PENDING, current.visitOutcome(), decision, null, null));
                decisions.publish(context, decision);
                yield RPCResult.of(Action.ACCEPTED);
            }
        };
    }

    @RPC(lockAttributes = "application-state")
    @SuppressWarnings("unchecked")
    public RPCResult<Action> withdraw(Context context) {
        State current = state.get(context);
        if (current.phase() == Phase.APPROVED || current.phase() == Phase.DECLINED) {
            return RPCResult.of(Action.ALREADY_DECIDED);
        }
        if (current.phase() == Phase.WITHDRAWN) {
            return RPCResult.of(Action.WITHDRAWN);
        }
        state.set(context, new State(Phase.WITHDRAWN, current.visitOutcome(), null, Cleanup.PENDING, null));
        if (visit.get(context) == null && current.visitOutcome() == null) {
            // LaunchVisit may still be resolving a start whose acknowledgement was lost.
            return RPCResult.of(Action.ACCEPTED);
        }
        return RPCResult.of(Action.ACCEPTED, StepMovement.of(WithdrawVisit.class, null))
                .withCancelingSteps(RouteAfterLaunch.class, ObserveVisit.class, RecordVisitOutcome.class,
                        AwaitCounselor.class, SettleDecision.class);
    }

    private StepOptions lockedState() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Start or claim the matching independently tracked home visit."
    final class LaunchVisit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }

        public StepDecision execute(Context context, Application input) {
            if (state.get(context).phase() == Phase.WITHDRAWN) {
                return StepDecision.goTo(RouteAfterLaunch.class, null);
            }
            VisitRuns.Claim claim = visits.startOrClaim(application.get(context).visit(), "adoption-visit-" + context.getRunId());
            if (claim != null) {
                visit.set(context, claim);
            }
            return StepDecision.goTo(RouteAfterLaunch.class, null);
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Route the application according to the visit claim and any early withdrawal."
    final class RouteAfterLaunch implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public StepDecision execute(Context context, Void input) {
            if (state.get(context).phase() == Phase.WITHDRAWN) {
                return StepDecision.goTo(WithdrawVisit.class, null);
            }
            if (visit.get(context) == null) {
                return StepDecision.goTo(RecordVisitOutcome.class, "VISIT_NUMBER_CONFLICT");
            }
            return StepDecision.goTo(ObserveVisit.class, null);
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Reconcile the outcome of the specific visit run claimed by this application."
    final class ObserveVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(3)));
        }

        public StepDecision execute(Context context, Void input) {
            VisitRuns.Observation result = visits.observe(visit.get(context));
            if (result.running()) {
                return StepDecision.goTo(ObserveVisit.class, null);
            }
            HomeVisitFlow.State outcome = result.outcome();
            if (outcome == null) {
                return StepDecision.goTo(RecordVisitOutcome.class, "NO_VISIT_RESULT");
            }
            return StepDecision.goTo(RecordVisitOutcome.class, switch (outcome.phase()) {
                case BOOKING, SCHEDULED, STOPPING -> "NO_VISIT_RESULT";
                default -> outcome.phase().name();
            });
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Send a passed application to the counselor and propose decline for any other visit outcome."
    final class RecordVisitOutcome implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public StepDecision execute(Context context, String outcome) {
            if (state.get(context).phase() == Phase.WITHDRAWN) {
                return StepDecision.deadEnd();
            }
            if ("PASS".equals(outcome)) {
                state.set(context, new State(Phase.COUNSELOR_REVIEW, outcome, null, null, null));
                return StepDecision.goTo(AwaitCounselor.class, null);
            }
            state.set(context, new State(Phase.DECISION_PENDING, outcome, Decision.DECLINE, null, null));
            return StepDecision.goTo(SettleDecision.class, null);
        }
    }

    // dex:group group-id:counselor group-label:"Counselor"
    // dex:explanation text:"Wait for the counselor to approve or decline the application."
    final class AwaitCounselor implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(decisions.forOne());
        }

        public StepDecision execute(Context context, Void input) {
            return StepDecision.goTo(SettleDecision.class, null);
        }
    }

    // dex:group group-id:counselor group-label:"Counselor"
    // dex:explanation text:"Allow a concurrent withdrawal to take priority before committing a final decision."
    final class SettleDecision implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(2)));
        }

        public StepDecision execute(Context context, Void input) {
            State current = state.get(context);
            if (current.phase() == Phase.WITHDRAWN) {
                return StepDecision.deadEnd();
            }
            Phase phase = current.proposedDecision() == Decision.APPROVE ? Phase.APPROVED : Phase.DECLINED;
            State decided = new State(phase, current.visitOutcome(), current.proposedDecision(), null, null);
            state.set(context, decided);
            return StepDecision.forceComplete(decided);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Check whether the application's claimed visit is still active."
    final class WithdrawVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return cleanupOptions(); }

        public StepDecision execute(Context context, Void input) {
            VisitRuns.Claim claim = visit.get(context);
            if (claim == null) {
                return StepDecision.forceComplete(recordWithdrawal(context, Cleanup.NO_VISIT));
            }
            String outcome = state.get(context).visitOutcome();
            // The application's result remains available after Dex purges the visit's run.
            if ("PASS".equals(outcome) || "FAIL".equals(outcome)) {
                return StepDecision.forceComplete(recordWithdrawal(context, Cleanup.ALREADY_ENDED));
            }
            VisitRuns.Observation observation = visits.observe(claim);
            if (!observation.running()) {
                Cleanup cleanup = cancellationOf(observation.outcome());
                if (cleanup == Cleanup.STOPPED) cleanup = Cleanup.ALREADY_ENDED;
                return StepDecision.forceComplete(recordWithdrawal(context, cleanup));
            }
            return StepDecision.goTo(RequestVisitCancellation.class, null);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Request cancellation of the exact visit run that was active during withdrawal."
    final class RequestVisitCancellation implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return cleanupOptions(); }

        public StepDecision execute(Context context, Void input) {
            visits.requestStop(visit.get(context));
            return StepDecision.goTo(AwaitVisitCancellation.class, null);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Wait until the claimed visit closes and record its confirmed cancellation."
    final class AwaitVisitCancellation implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return cleanupOptions(); }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1)));
        }

        public StepDecision execute(Context context, Void input) {
            VisitRuns.Observation observation = visits.observe(visit.get(context));
            if (observation.running()) {
                return StepDecision.goTo(AwaitVisitCancellation.class, null);
            }
            return StepDecision.forceComplete(recordWithdrawal(context, cancellationOf(observation.outcome())));
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Keep the withdrawal and expose cleanup that could not be confirmed."
    final class RecordUnconfirmedCleanup implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepDecision execute(Context context, Void input) {
            return StepDecision.forceComplete(recordWithdrawal(context, Cleanup.UNCONFIRMED));
        }
    }

    private StepOptions cleanupOptions() {
        return StepOptions.newBuilder().onExecuteFailureProceedTo(RecordUnconfirmedCleanup.class).build();
    }

    private Cleanup cancellationOf(HomeVisitFlow.State outcome) {
        if (outcome == null) {
            return Cleanup.UNCONFIRMED;
        }
        if (outcome.providerStatus() == VisitService.Status.CANCELLED && outcome.stopReason() != null) {
            return Cleanup.STOPPED;
        }
        return switch (outcome.phase()) {
            case PASS, FAIL, CANCELLED, TIMED_OUT, SERVICE_ERROR -> Cleanup.ALREADY_ENDED;
            default -> Cleanup.UNCONFIRMED;
        };
    }

    private State recordWithdrawal(Context context, Cleanup cleanup) {
        State current = state.get(context);
        String stoppedNumber = cleanup == Cleanup.STOPPED ? visit.get(context).visitNumber() : null;
        State withdrawn = new State(Phase.WITHDRAWN, current.visitOutcome(), null, cleanup, stoppedNumber);
        state.set(context, withdrawn);
        return withdrawn;
    }
}
