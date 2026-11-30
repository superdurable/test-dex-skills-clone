package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;

public class AdoptionApplicationFlow implements Flow<AdoptionApplicationFlow.Application> {
    public record Application(String applicationNumber, String applicant, String animal) {
        HomeVisitFlow.Visit visit() {
            return new HomeVisitFlow.Visit("app-" + applicationNumber, applicationNumber, applicant, animal);
        }
    }

    public enum Phase { WAITING_FOR_VISIT, WAITING_FOR_COUNSELOR, APPROVED, DECLINED, WITHDRAWN }
    public enum Decision { APPROVE, DECLINE }
    public enum Cleanup { PENDING, STOPPED, NOT_NEEDED, UNCONFIRMED }
    public enum Admission { ACCEPTED, ALREADY_RECEIVED, INELIGIBLE, CLOSED }

    public final Attribute<Application> application = Attribute.define("application", Application.class);
    public final Attribute<Phase> phase = Attribute.define("application-phase", Phase.class);
    public final Attribute<VisitJobs.ClaimedVisit> claimedVisit =
            Attribute.define("claimed-visit", VisitJobs.ClaimedVisit.class);
    public final Attribute<HomeVisitFlow.Phase> visitOutcome =
            Attribute.define("visit-outcome", HomeVisitFlow.Phase.class);
    public final Attribute<Decision> counselorDecision = Attribute.define("counselor-decision", Decision.class);
    public final Attribute<Cleanup> cleanup = Attribute.define("withdrawal-cleanup", Cleanup.class);
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);
    public final Channel<String> activity = Channel.define("application-activity", String.class);

    private final VisitJobs visits;
    private final Duration pollInterval;
    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final ReconcileVisitStart reconcileVisitStart = new ReconcileVisitStart();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final RetryVisitRead retryVisitRead = new RetryVisitRead();
    private final ApplyVisitResult applyVisitResult = new ApplyVisitResult();
    private final AwaitCounselor awaitCounselor = new AwaitCounselor();
    private final DecideApplication decideApplication = new DecideApplication();
    private final StopClaimedVisit stopClaimedVisit = new StopClaimedVisit();
    private final ConfirmVisitStop confirmVisitStop = new ConfirmVisitStop();
    private final RecordWithdrawal recordWithdrawal = new RecordWithdrawal();

    AdoptionApplicationFlow(VisitJobs visits, Duration pollInterval) {
        this.visits = visits;
        this.pollInterval = pollInterval;
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(startHomeVisit).otherSteps(reconcileVisitStart, awaitVisit,
                retryVisitRead, applyVisitResult, awaitCounselor, decideApplication,
                stopClaimedVisit, confirmVisitStop, recordWithdrawal);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(application, phase, claimedVisit, visitOutcome,
                counselorDecision, cleanup, stoppedVisitNumber, activity);
    }

    @RPC(lockAttributes = {"application-phase"})
    public RPCResult<Admission> withdraw(Context context) {
        Phase current = phase.get(context);
        if (current == Phase.WITHDRAWN) return RPCResult.of(Admission.ALREADY_RECEIVED);
        if (current == Phase.APPROVED || current == Phase.DECLINED) return RPCResult.of(Admission.CLOSED);

        phase.set(context, Phase.WITHDRAWN);
        cleanup.set(context, Cleanup.PENDING);
        activity.publish(context, "withdrawal");
        return RPCResult.of(Admission.ACCEPTED);
    }

    @RPC(lockAttributes = {"application-phase"})
    public RPCResult<Admission> submitDecision(Context context, Decision decision) {
        Phase current = phase.get(context);
        if (current == Phase.WAITING_FOR_VISIT) return RPCResult.of(Admission.INELIGIBLE);
        if (current != Phase.WAITING_FOR_COUNSELOR) return RPCResult.of(Admission.CLOSED);
        Decision recorded = counselorDecision.get(context);
        if (recorded != null) {
            return RPCResult.of(recorded == decision ? Admission.ALREADY_RECEIVED : Admission.INELIGIBLE);
        }

        counselorDecision.set(context, decision);
        activity.publish(context, "counselor-decision");
        return RPCResult.of(Admission.ACCEPTED);
    }

    private StepOptions phaseLocked() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(phase)).build();
    }

    private boolean withdrawn(Context context) {
        return phase.get(context) == Phase.WITHDRAWN;
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Start or claim the independently tracked visit."
    final class StartHomeVisit implements Step<Application> {
        @Override public Class<Application> getInputType() { return Application.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(45))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(4).totalDuration(Duration.ofMinutes(2)).build())
                    .onExecuteFailureProceedTo(ReconcileVisitStart.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Application input) {
            if (withdrawn(context)) {
                return StepDecision.goTo(ReconcileVisitStart.class, input);
            }
            try {
                claimedVisit.set(context, visits.startOrClaim(input.visit()));
                return StepDecision.goTo(AwaitVisit.class, null);
            } catch (VisitJobs.Conflict conflict) {
                return StepDecision.goTo(ApplyVisitResult.class, HomeVisitFlow.Phase.UNAVAILABLE);
            }
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Recover the visit identity after an uncertain start."
    final class ReconcileVisitStart implements Step<Application> {
        @Override public Class<Application> getInputType() { return Application.class; }

        @Override
        public StepDecision execute(Context context, Application input) {
            try {
                claimedVisit.set(context, visits.findOriginal(application.get(context).visit()));
                return StepDecision.goTo(AwaitVisit.class, null);
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException | VisitJobs.Conflict absent) {
                if (withdrawn(context)) {
                    return StepDecision.goTo(RecordWithdrawal.class, Cleanup.NOT_NEEDED);
                }
                return StepDecision.goTo(ApplyVisitResult.class, HomeVisitFlow.Phase.UNAVAILABLE);
            }
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Wait for a withdrawal or check the claimed visit run."
    final class AwaitVisit implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(1).build())
                    .onExecuteFailureProceedTo(RetryVisitRead.class).build();
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            if (withdrawn(context)) return Wait.skipImmediately();
            return Wait.anyOf(activity.forOne(), Timer.byDuration(pollInterval, "application-visit-poll"));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (withdrawn(context)) return StepDecision.goTo(StopClaimedVisit.class, null);
            VisitJobs.Observation observation = visits.observe(claimedVisit.get(context));
            if (observation.running()) return StepDecision.goTo(AwaitVisit.class, null);
            HomeVisitFlow.Phase result = observation.phase();
            if (result == null || result == HomeVisitFlow.Phase.BOOKING
                    || result == HomeVisitFlow.Phase.SCHEDULED || result == HomeVisitFlow.Phase.STOPPING) {
                result = HomeVisitFlow.Phase.UNAVAILABLE;
            }
            return StepDecision.goTo(ApplyVisitResult.class, result);
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Check again with a fresh snapshot after a transient lookup failure."
    final class RetryVisitRead implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            return StepDecision.goTo(AwaitVisit.class, null);
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Open counselor review after a passed visit or propose a decline."
    final class ApplyVisitResult implements Step<HomeVisitFlow.Phase> {
        @Override public Class<HomeVisitFlow.Phase> getInputType() { return HomeVisitFlow.Phase.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, HomeVisitFlow.Phase result) {
            visitOutcome.set(context, result);
            if (withdrawn(context)) return StepDecision.goTo(StopClaimedVisit.class, null);
            if (result == HomeVisitFlow.Phase.PASS) {
                phase.set(context, Phase.WAITING_FOR_COUNSELOR);
                return StepDecision.goTo(AwaitCounselor.class, null);
            }
            return StepDecision.goTo(DecideApplication.class, Decision.DECLINE);
        }
    }

    // dex:group group-id:counseling group-label:"Counselor review"
    // dex:explanation text:"Wait for the counselor's submission or an applicant withdrawal."
    final class AwaitCounselor implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(activity.forOne());
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (withdrawn(context)) return StepDecision.goTo(StopClaimedVisit.class, null);
            return StepDecision.goTo(DecideApplication.class, counselorDecision.get(context));
        }
    }

    // dex:group group-id:decision group-label:"Application decision"
    // dex:explanation text:"Allow near-simultaneous withdrawal to win before committing the decision."
    final class DecideApplication implements Step<Decision> {
        @Override public Class<Decision> getInputType() { return Decision.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public Wait waitFor(Context context, Decision input) {
            if (withdrawn(context)) return Wait.skipImmediately();
            return Wait.anyOf(activity.forOne(), Timer.byDuration(Duration.ofSeconds(2), "decision-window"));
        }

        @Override
        public StepDecision execute(Context context, Decision input) {
            if (withdrawn(context)) return StepDecision.goTo(StopClaimedVisit.class, null);
            Phase result = input == Decision.APPROVE ? Phase.APPROVED : Phase.DECLINED;
            phase.set(context, result);
            return StepDecision.forceComplete(result);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Request cancellation of the exact visit run the application claimed."
    final class StopClaimedVisit implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            VisitJobs.ClaimedVisit visit = claimedVisit.get(context);
            if (visit == null) return StepDecision.goTo(RecordWithdrawal.class, Cleanup.NOT_NEEDED);
            HomeVisitFlow.Phase result = visitOutcome.get(context);
            if (result == HomeVisitFlow.Phase.PASS || result == HomeVisitFlow.Phase.FAIL
                    || result == HomeVisitFlow.Phase.EXPIRED) {
                return StepDecision.goTo(RecordWithdrawal.class, Cleanup.NOT_NEEDED);
            }
            try {
                visits.stop(visit);
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                return StepDecision.goTo(RecordWithdrawal.class, Cleanup.UNCONFIRMED);
            }
            return StepDecision.goTo(ConfirmVisitStop.class, null);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Check that the claimed run closed and whether its provider visit was stopped."
    final class ConfirmVisitStop implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1), "verify-visit-stop"));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            VisitJobs.Observation observation = visits.observe(claimedVisit.get(context));
            if (observation.running()) return StepDecision.goTo(ConfirmVisitStop.class, null);
            HomeVisitFlow.Phase result = observation.phase();
            Cleanup confirmation = Cleanup.UNCONFIRMED;
            if (result == HomeVisitFlow.Phase.CANCELLED) confirmation = Cleanup.STOPPED;
            if (result == HomeVisitFlow.Phase.PASS || result == HomeVisitFlow.Phase.FAIL
                    || result == HomeVisitFlow.Phase.EXPIRED || result == HomeVisitFlow.Phase.UNAVAILABLE) {
                confirmation = Cleanup.NOT_NEEDED;
            }
            if (result != null) visitOutcome.set(context, result);
            return StepDecision.goTo(RecordWithdrawal.class, confirmation);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Save the cancellation result and stop number, then close the application."
    final class RecordWithdrawal implements Step<Cleanup> {
        @Override public Class<Cleanup> getInputType() { return Cleanup.class; }

        @Override
        public StepDecision execute(Context context, Cleanup result) {
            cleanup.set(context, result);
            if (result == Cleanup.STOPPED) {
                stoppedVisitNumber.set(context, claimedVisit.get(context).visitNumber());
            }
            return StepDecision.forceComplete(Phase.WITHDRAWN);
        }
    }
}
