package examboards;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.Supplier;

import examboards.Marking.Admission;
import examboards.Marking.AdmissionStatus;
import examboards.Marking.Job;
import examboards.Marking.Progress;

public class MarkingSessionFlow implements Flow<Void> {
    public static final int MAX_WAITING = 2_000;
    public static final int MAX_ACTIVE = 10;
    private static final Duration POLL_INTERVAL = Duration.ofSeconds(1);

    public final Attribute<Progress> progress = Attribute.define("progress", Progress.class);
    public final Attribute<QueueState> queue = Attribute.define("queue", QueueState.class);
    public final AttributeMap<Job> receipts = AttributeMap.define("admission-receipts", Job.class);

    private final Supplier<Client> client;
    private final GradingJobFlow grading;
    private final Dispatch dispatch = new Dispatch();
    private final StartGrade startGrade = new StartGrade();
    private final ObserveGrade observeGrade = new ObserveGrade();
    private final WaitForScoringExpiry waitForScoringExpiry = new WaitForScoringExpiry();
    private final SettleGrade settleGrade = new SettleGrade();
    private final ResumeStart resumeStart = new ResumeStart();
    private final ResumeObservation resumeObservation = new ResumeObservation();

    public MarkingSessionFlow(Supplier<Client> client, GradingJobFlow grading) {
        this.client = client;
        this.grading = grading;
    }

    public record QueueState(List<Job> waiting, List<Job> active, boolean dispatchScheduled) {}
    public record ClaimedGrade(Job job, String runId) {}
    public record Settlement(Job job, boolean graded) {}

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(progress, queue, receipts);
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(dispatch).otherSteps(startGrade, observeGrade,
                waitForScoringExpiry, settleGrade, resumeStart, resumeObservation);
    }

    @RPC(lockAttributes = "progress")
    public RPCResult<Admission> admit(Context context, Job job) {
        Job previous = receipts.get(context, job.operationId());
        if (previous != null) {
            return RPCResult.of(Admission.of(previous.equals(job)
                    ? AdmissionStatus.ACCEPTED : AdmissionStatus.REQUEST_CONFLICT, previous));
        }

        Progress current = progress.get(context);
        if (current.ended()) {
            return RPCResult.of(Admission.of(AdmissionStatus.ENDED, job));
        }

        QueueState state = queue.get(context);
        if (job.regrade() && (containsJob(state.waiting(), job) || containsJob(state.active(), job))) {
            return RPCResult.of(Admission.of(AdmissionStatus.ALREADY_QUEUED, job));
        }
        if (current.waiting() == MAX_WAITING) {
            return RPCResult.of(Admission.of(AdmissionStatus.FULL, job));
        }

        List<Job> waiting = new ArrayList<>(state.waiting());
        waiting.add(job);
        boolean schedule = !state.dispatchScheduled() && current.beingGraded() < MAX_ACTIVE;
        queue.set(context, new QueueState(waiting, state.active(), state.dispatchScheduled() || schedule));
        progress.set(context, new Progress(current.sessionNumber(), false, current.graded(),
                current.beingGraded(), waiting.size(), current.failed()));
        receipts.set(context, job.operationId(), job);
        Admission accepted = Admission.of(AdmissionStatus.ACCEPTED, job);
        if (schedule) {
            return RPCResult.of(accepted, StepMovement.of(Dispatch.class, null));
        }
        return RPCResult.of(accepted);
    }

    private static boolean containsJob(List<Job> jobs, Job job) {
        return jobs.stream().anyMatch(other -> other.gradingNumber().equals(job.gradingNumber()));
    }

    private StepOptions withProgressLock() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(progress)).build();
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Reserve the next available grading slot and continue while there is capacity."
    final class Dispatch implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return withProgressLock();
        }

        @Override
        public StepDecision execute(Context context, Void ignored) {
            Progress current = progress.get(context);
            QueueState state = queue.get(context);
            if (state.waiting().isEmpty() || state.active().size() == MAX_ACTIVE) {
                queue.set(context, new QueueState(state.waiting(), state.active(), false));
                return StepDecision.deadEnd();
            }

            Job next = state.waiting().getFirst();
            List<Job> waiting = new ArrayList<>(state.waiting().subList(1, state.waiting().size()));
            List<Job> active = new ArrayList<>(state.active());
            active.add(next);
            boolean more = !waiting.isEmpty() && active.size() < MAX_ACTIVE;
            queue.set(context, new QueueState(waiting, active, more));
            progress.set(context, new Progress(current.sessionNumber(), false, current.graded(),
                    active.size(), waiting.size(), current.failed()));
            if (more) {
                return StepDecision.goToMany(StepMovement.of(StartGrade.class, next),
                        StepMovement.of(Dispatch.class, null));
            }
            return StepDecision.goTo(StartGrade.class, next);
        }
    }

    // dex:group group-id:grading group-label:"Grading job"
    // dex:explanation text:"Start or reclaim the grading run associated with this reserved slot."
    final class StartGrade implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().onExecuteFailureProceedTo(ResumeStart.class).build();
        }

        @Override
        public StepDecision execute(Context context, Job job) {
            Client dex = client.get();
            String flowId = Marking.gradingId(job.gradingNumber());
            if (job.regrade()) {
                FlowInfo latest;
                try {
                    latest = dex.describeFlow(flowId);
                } catch (FlowNotFoundException missing) {
                    return StepDecision.goTo(SettleGrade.class, new Settlement(job, false));
                }
                Job recorded = dex.getAttributes(flowId, grading.job).get(grading.job).orElseThrow();
                if (recorded.equals(job)) {
                    return StepDecision.goTo(ObserveGrade.class, new ClaimedGrade(job, latest.getRunId()));
                }
                if (!latest.getRunId().equals(job.previousRunId()) || latest.getStatus() == FlowStatus.RUNNING) {
                    return StepDecision.goTo(SettleGrade.class, new Settlement(job, false));
                }
            }

            StartFlowOptions options = StartFlowOptions.newBuilder()
                    .requestId(job.operationId())
                    .ignoreAlreadyStarted(true)
                    .idReusePolicy(job.regrade() ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW)
                    .addAttribute(grading.job, job)
                    .build();
            String runId = dex.startFlow(grading, flowId, null, options);
            return StepDecision.goTo(ObserveGrade.class, new ClaimedGrade(job, runId));
        }
    }

    // dex:group group-id:grading group-label:"Grading job"
    // dex:explanation text:"Check the claimed grading run and keep the slot until the run settles."
    final class ObserveGrade implements Step<ClaimedGrade> {
        @Override
        public Class<ClaimedGrade> getInputType() {
            return ClaimedGrade.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().onExecuteFailureProceedTo(ResumeObservation.class).build();
        }

        @Override
        public Wait waitFor(Context context, ClaimedGrade claimed) {
            return Wait.until(Timer.byDuration(POLL_INTERVAL));
        }

        @Override
        public StepDecision execute(Context context, ClaimedGrade claimed) {
            Client dex = client.get();
            String id = Marking.gradingId(claimed.job().gradingNumber());
            // This slot is the sole starter for the grading number until it settles.
            FlowInfo run;
            try {
                run = dex.describeFlow(id);
            } catch (FlowNotFoundException missing) {
                return StepDecision.goTo(WaitForScoringExpiry.class, claimed.job());
            }
            if (!Objects.equals(run.getRunId(), claimed.runId())) {
                return StepDecision.goTo(WaitForScoringExpiry.class, claimed.job());
            }
            if (run.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(ObserveGrade.class, claimed);
            }
            if (run.getStatus() == FlowStatus.COMPLETED) {
                return StepDecision.goTo(SettleGrade.class, new Settlement(claimed.job(), true));
            }
            if (dex.getAttributes(id, grading.result).get(grading.result).isPresent()) {
                return StepDecision.goTo(SettleGrade.class, new Settlement(claimed.job(), false));
            }
            return StepDecision.goTo(WaitForScoringExpiry.class, claimed.job());
        }
    }

    // dex:group group-id:grading group-label:"Grading job"
    // dex:explanation text:"Allow time for a scoring request with an unknown outcome to finish."
    final class WaitForScoringExpiry implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public Wait waitFor(Context context, Job job) {
            return Wait.until(Timer.byDuration(GradingJobFlow.MAX_SCORING_DURATION));
        }

        @Override
        public StepDecision execute(Context context, Job job) {
            return StepDecision.goTo(SettleGrade.class, new Settlement(job, false));
        }
    }

    // dex:group group-id:grading group-label:"Grading job"
    // dex:explanation text:"Resume starting the same grading run after a prolonged Dex failure."
    final class ResumeStart implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public StepDecision execute(Context context, Job job) {
            return StepDecision.goTo(StartGrade.class, job);
        }
    }

    // dex:group group-id:grading group-label:"Grading job"
    // dex:explanation text:"Resume monitoring the claimed grading run after a prolonged Dex failure."
    final class ResumeObservation implements Step<ClaimedGrade> {
        @Override
        public Class<ClaimedGrade> getInputType() {
            return ClaimedGrade.class;
        }

        @Override
        public StepDecision execute(Context context, ClaimedGrade claimed) {
            return StepDecision.goTo(ObserveGrade.class, claimed);
        }
    }

    // dex:group group-id:settle group-label:"Settle"
    // dex:explanation text:"Release the slot, update progress and close the session when the last job settles."
    final class SettleGrade implements Step<Settlement> {
        @Override
        public Class<Settlement> getInputType() {
            return Settlement.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return withProgressLock();
        }

        @Override
        public StepDecision execute(Context context, Settlement settlement) {
            Progress current = progress.get(context);
            QueueState state = queue.get(context);
            List<Job> active = new ArrayList<>(state.active());
            Job finished = settlement.job();
            active.remove(finished);

            boolean firstPass = finished.previousRunId() == null;
            long graded = current.graded() + (firstPass && settlement.graded() ? 1 : 0);
            long failed = current.failed() + (firstPass && !settlement.graded() ? 1 : 0);
            if (state.waiting().isEmpty() && active.isEmpty()) {
                Progress ended = new Progress(current.sessionNumber(), true, graded, 0, 0, failed);
                progress.set(context, ended);
                queue.delete(context);
                return StepDecision.forceComplete(ended);
            }

            boolean schedule = !state.dispatchScheduled() && !state.waiting().isEmpty();
            queue.set(context, new QueueState(state.waiting(), active, state.dispatchScheduled() || schedule));
            progress.set(context, new Progress(current.sessionNumber(), false,
                    graded, active.size(), state.waiting().size(), failed));
            if (schedule) {
                return StepDecision.goTo(Dispatch.class, null);
            }
            return StepDecision.deadEnd();
        }
    }
}
