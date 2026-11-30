package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.time.Duration;
import java.util.function.Supplier;

public class AdoptionFlow implements Flow<AdoptionFlow.Application> {
    private static final Duration STOP_CHECK_INTERVAL = Duration.ofSeconds(1);
    private static final Duration DECISION_WINDOW = Duration.ofSeconds(1);

    public record Application(String applicationNumber, String applicant, String animal) {
        HomeVisitFlow.Visit visit() {
            return new HomeVisitFlow.Visit(HomeVisitFlow.APPLICATION_VISIT_PREFIX + applicationNumber,
                    applicationNumber, applicant, animal);
        }
    }

    public enum Status { HOME_VISIT, COUNSELOR_REVIEW, WITHDRAWING, WITHDRAWN, APPROVED, DECLINED }
    public enum CounselorDecision { APPROVE, DECLINE }

    public record State(Application application, String visitNumber, Status status,
                        HomeVisitFlow.Status visitOutcome, String stoppedVisitNumber) {
        boolean terminal() {
            return status == Status.WITHDRAWN || status == Status.APPROVED || status == Status.DECLINED;
        }

        State with(Status next, HomeVisitFlow.Status outcome, String stoppedNumber) {
            return new State(application, visitNumber, next, outcome, stoppedNumber);
        }
    }

    public final Attribute<State> state = Attribute.define("application-state", State.class);
    public final Attribute<String> visitRunId = Attribute.define("visit-run-id", String.class);
    public final Attribute<CounselorDecision> proposal = Attribute.define("counselor-proposal", CounselorDecision.class);
    public final Channel<Boolean> updates = Channel.define("application-updates", Boolean.class);

    private final HomeVisitFlow visits;
    private final Supplier<Client> dex;
    private final StartVisit startVisit = new StartVisit();
    private final RecoverVisitStart recoverVisitStart = new RecoverVisitStart();
    private final ObserveVisit observeVisit = new ObserveVisit();
    private final ReviewVisit reviewVisit = new ReviewVisit();
    private final AwaitCounselor awaitCounselor = new AwaitCounselor();
    private final FinalizeDecision finalizeDecision = new FinalizeDecision();
    private final StopVisit stopVisit = new StopVisit();
    private final ConfirmWithdrawal confirmWithdrawal = new ConfirmWithdrawal();

    AdoptionFlow(HomeVisitFlow visits, Supplier<Client> dex) {
        this.visits = visits;
        this.dex = dex;
    }

    static String id(String applicationNumber) {
        return "application-" + applicationNumber;
    }

    String start(Client client, Application application, String requestId) {
        return client.startFlow(this, id(application.applicationNumber()), application,
                StartFlowOptions.newBuilder().idReusePolicy(IdReusePolicy.DISALLOW)
                        .requestId(requestId).ignoreAlreadyStarted(true)
                        .addAttribute(state, new State(application, application.visit().visitNumber(),
                                Status.HOME_VISIT, null, null))
                        .build());
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, visitRunId, proposal, updates);
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(startVisit).otherSteps(recoverVisitStart, observeVisit, reviewVisit,
                awaitCounselor, finalizeDecision, stopVisit, confirmWithdrawal);
    }

    @RPC(lockAttributes = "application-state")
    public RPCResult<Status> withdraw(Context context) {
        State current = state.get(context);
        if (current.terminal() || current.status() == Status.WITHDRAWING) {
            return RPCResult.of(current.status());
        }
        state.set(context, current.with(Status.WITHDRAWING, current.visitOutcome(), null));
        updates.publish(context, true);
        return RPCResult.of(Status.WITHDRAWING);
    }

    @RPC(lockAttributes = "application-state")
    public RPCResult<Boolean> submitDecision(Context context, CounselorDecision decision) {
        if (state.get(context).status() != Status.COUNSELOR_REVIEW) return RPCResult.of(false);
        CounselorDecision existing = proposal.get(context);
        if (existing != null) return RPCResult.of(existing == decision);
        proposal.set(context, decision);
        updates.publish(context, true);
        return RPCResult.of(true);
    }

    private StepOptions lockState() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Start the independently tracked home visit and record its exact run ID."
    final class StartVisit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofSeconds(30)).build())
                    .onExecuteFailureProceedTo(RecoverVisitStart.class).build();
        }

        public StepDecision execute(Context context, Application application) {
            if (state.get(context).status() == Status.WITHDRAWING) {
                return StepDecision.goTo(StopVisit.class, null);
            }
            String runId = visits.start(dex.get(), application.visit(), "application:" + context.getRunId(), null);
            visitRunId.set(context, runId);
            return StepDecision.goTo(ObserveVisit.class, 0);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Reconcile an uncertain visit start before deciding how the application proceeds."
    final class RecoverVisitStart implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }

        public StepDecision execute(Context context, Application application) {
            try {
                // Reissue the initial, idempotent start to resolve a lost response. If a withdrawal
                // raced a successful start, the child must still be located and stopped.
                String runId = visits.start(dex.get(), application.visit(), "application:" + context.getRunId(), null);
                visitRunId.set(context, runId);
                return StepDecision.goTo(ObserveVisit.class, 0);
            } catch (FlowAlreadyStartedException conflict) {
                // The reserved number should only have been started by this application.
                return StepDecision.goTo(ReviewVisit.class, HomeVisitFlow.Status.ERROR);
            }
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Reconcile the claimed visit's Dex status or wake immediately for withdrawal."
    final class ObserveVisit implements Step<Integer> {
        public Class<Integer> getInputType() { return Integer.class; }

        public Wait waitFor(Context context, Integer completedChecks) {
            if (state.get(context).status() == Status.WITHDRAWING) return Wait.skipImmediately();
            return Wait.anyOf(updates.forOne(), Timer.byDuration(VisitPolling.interval(completedChecks)));
        }

        public StepDecision execute(Context context, Integer completedChecks) {
            State current = state.get(context);
            if (current.status() == Status.WITHDRAWING) return StepDecision.goTo(StopVisit.class, null);
            String runId = visitRunId.get(context);
            FlowInfo info = findVisit(current.visitNumber(), runId);
            if (info != null && info.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(ObserveVisit.class, completedChecks + 1);
            }
            HomeVisitFlow.Status result = readVisitOutcome(current.visitNumber(), info);
            return StepDecision.goTo(ReviewVisit.class, result);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Give withdrawal priority before routing the visit outcome."
    final class ReviewVisit implements Step<HomeVisitFlow.Status> {
        public Class<HomeVisitFlow.Status> getInputType() { return HomeVisitFlow.Status.class; }
        public StepOptions getStepOptions() { return lockState(); }

        public Wait waitFor(Context context, HomeVisitFlow.Status outcome) {
            return Wait.anyOf(updates.forOne(), Timer.byDuration(DECISION_WINDOW));
        }

        public StepDecision execute(Context context, HomeVisitFlow.Status outcome) {
            State current = state.get(context);
            if (current.status() == Status.WITHDRAWING) return StepDecision.goTo(StopVisit.class, null);
            if (outcome == HomeVisitFlow.Status.PASS) {
                state.set(context, current.with(Status.COUNSELOR_REVIEW, outcome, null));
                return StepDecision.goTo(AwaitCounselor.class, null);
            }
            State declined = current.with(Status.DECLINED, outcome, null);
            state.set(context, declined);
            return StepDecision.forceComplete(declined);
        }
    }

    // dex:group group-id:counselor group-label:"Counselor review"
    // dex:explanation text:"Wait for a counselor proposal or a withdrawal."
    final class AwaitCounselor implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public Wait waitFor(Context context, Void ignored) {
            if (state.get(context).status() == Status.WITHDRAWING || proposal.get(context) != null) {
                return Wait.skipImmediately();
            }
            return Wait.until(updates.forOne());
        }

        public StepDecision execute(Context context, Void ignored) {
            if (state.get(context).status() == Status.WITHDRAWING) {
                return StepDecision.goTo(StopVisit.class, null);
            }
            return StepDecision.goTo(FinalizeDecision.class, null);
        }
    }

    // dex:group group-id:counselor group-label:"Counselor review"
    // dex:explanation text:"Commit the counselor decision after the withdrawal window."
    final class FinalizeDecision implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return lockState(); }

        public Wait waitFor(Context context, Void ignored) {
            return Wait.until(Timer.byDuration(DECISION_WINDOW));
        }

        public StepDecision execute(Context context, Void ignored) {
            State current = state.get(context);
            if (current.status() == Status.WITHDRAWING) return StepDecision.goTo(StopVisit.class, null);
            CounselorDecision decision = proposal.get(context);
            if (decision == null) return StepDecision.goTo(AwaitCounselor.class, null);
            Status status = decision == CounselorDecision.APPROVE ? Status.APPROVED : Status.DECLINED;
            State decided = current.with(status, current.visitOutcome(), null);
            state.set(context, decided);
            return StepDecision.forceComplete(decided);
        }
    }

    // dex:group group-id:withdraw group-label:"Withdraw application"
    // dex:explanation text:"Request cancellation from the claimed visit run if it is still active."
    final class StopVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepDecision execute(Context context, Void ignored) {
            State current = state.get(context);
            String runId = visitRunId.get(context);
            FlowInfo info = runId == null ? null : findVisit(current.visitNumber(), runId);
            if (info != null && info.getStatus() == FlowStatus.RUNNING) {
                HomeVisitFlow stub = dex.get().newRpcStub(HomeVisitFlow.class,
                        HomeVisitFlow.id(current.visitNumber()), runId);
                try {
                    dex.get().invokeRPC(stub::stopVisit, HomeVisitFlow.StopReason.WITHDRAWAL);
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                    // A concurrent visit result may have closed the run. Confirm the final state below.
                }
            }
            return StepDecision.goTo(ConfirmWithdrawal.class, null);
        }
    }

    // dex:group group-id:withdraw group-label:"Withdraw application"
    // dex:explanation text:"Close the application and record the visit number if withdrawal stopped it."
    final class ConfirmWithdrawal implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public Wait waitFor(Context context, Void ignored) {
            return Wait.until(Timer.byDuration(STOP_CHECK_INTERVAL));
        }

        public StepDecision execute(Context context, Void ignored) {
            State current = state.get(context);
            String runId = visitRunId.get(context);
            FlowInfo info = runId == null ? null : findVisit(current.visitNumber(), runId);
            if (info != null && info.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(ConfirmWithdrawal.class, null);
            }
            HomeVisitFlow.State visitState = readCompletedVisit(current.visitNumber(), info);
            boolean stopped = visitState != null && visitState.status() == HomeVisitFlow.Status.CANCELLED
                    && visitState.stopReason() == HomeVisitFlow.StopReason.WITHDRAWAL;
            HomeVisitFlow.Status outcome = runId == null ? null
                    : visitState == null ? HomeVisitFlow.Status.ERROR : visitState.status();
            State withdrawn = current.with(Status.WITHDRAWN, outcome, stopped ? current.visitNumber() : null);
            state.set(context, withdrawn);
            return StepDecision.forceComplete(withdrawn);
        }
    }

    private FlowInfo findVisit(String number, String runId) {
        try {
            FlowInfo info = dex.get().describeFlow(HomeVisitFlow.id(number));
            return runId.equals(info.getRunId()) ? info : null;
        } catch (FlowNotFoundException missing) {
            return null;
        }
    }

    private HomeVisitFlow.Status readVisitOutcome(String number, FlowInfo info) {
        HomeVisitFlow.State result = readCompletedVisit(number, info);
        return result == null ? HomeVisitFlow.Status.ERROR : result.status();
    }

    private HomeVisitFlow.State readCompletedVisit(String number, FlowInfo info) {
        if (info == null || info.getStatus() != FlowStatus.COMPLETED) return null;
        // The controller disallows replacement while this application can still use the run.
        try {
            return dex.get().getAttributes(HomeVisitFlow.id(number), visits.state).get(visits.state).orElse(null);
        } catch (FlowNotFoundException missing) {
            return null;
        }
    }
}
