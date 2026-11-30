package exam;

import io.superdurable.dex.*;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Supplier;

import static exam.MarkingModel.*;

public class MarkingSession implements Flow<Job[]> {
    static final int MAX_GRADING = 10;
    static final int MAX_WAITING = 2000;

    final Attribute<SessionStatus> status = Attribute.define("status", SessionStatus.class);
    final Attribute<Queue> queue = Attribute.define("queue", Queue.class);
    final AttributeMap<String> receipts = AttributeMap.define("receipts", String.class);

    private final LaunchFirstBatch launchFirstBatch = new LaunchFirstBatch();
    private final StartGrading startGrading = new StartGrading();
    private final AwaitGrading awaitGrading = new AwaitGrading();
    private final RecordGrading recordGrading = new RecordGrading();
    private final Supplier<Client> client;
    private final GradingJob gradingJob;

    MarkingSession(Supplier<Client> client, GradingJob gradingJob) {
        this.client = client;
        this.gradingJob = gradingJob;
    }

    public record Queue(List<String> active, List<Job> waiting) {}

    public record RunningGrade(Job job, String runId) {}

    public record FinishedGrade(Job job, boolean scored) {}

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, queue, receipts);
    }

    @Override
    public StepList<Job[]> getSteps() {
        return StepList.startStep(launchFirstBatch).otherSteps(startGrading, awaitGrading, recordGrading);
    }

    StartFlowOptions initialState(List<Job> jobs, String requestId, IdReusePolicy reuse) {
        var first = jobs.getFirst();
        int slots = Math.min(MAX_GRADING, jobs.size());
        var initialQueue = new Queue(
                jobs.subList(0, slots).stream().map(Job::gradingNumber).toList(),
                jobs.subList(slots, jobs.size()));
        var options = StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(reuse)
                .addAttribute(queue, initialQueue)
                .addAttribute(status, new SessionStatus(first.sessionNumber(), false, 0, slots,
                        jobs.size() - slots, 0));
        for (var job : jobs) {
            options.addAttribute(receipts, job.receiptKey(), job.sheet().candidateNumber());
        }
        return options.build();
    }

    @RPC(lockAttributes = "queue")
    public RPCResult<Admission> admit(Context context, Job job) {
        var previousCandidate = receipts.get(context, job.receiptKey());
        if (previousCandidate != null) {
            var outcome = previousCandidate.equals(job.sheet().candidateNumber())
                    ? AdmissionStatus.ACCEPTED : AdmissionStatus.SHEET_CONFLICT;
            return RPCResult.of(new Admission(outcome, job.gradingNumber()));
        }

        var current = queue.get(context);
        if (current.waiting().size() >= MAX_WAITING) {
            return RPCResult.of(new Admission(AdmissionStatus.RETRY_LATER, job.gradingNumber()));
        }

        var active = new ArrayList<>(current.active());
        var waiting = new ArrayList<>(current.waiting());
        receipts.set(context, job.receiptKey(), job.sheet().candidateNumber());
        var accepted = new Admission(AdmissionStatus.ACCEPTED, job.gradingNumber());
        if (waiting.isEmpty() && active.size() < MAX_GRADING && !active.contains(job.gradingNumber())) {
            active.add(job.gradingNumber());
            save(context, active, waiting, 0, 0);
            return RPCResult.of(accepted, StepMovement.of(StartGrading.class, job));
        }

        waiting.add(job);
        save(context, active, waiting, 0, 0);
        return RPCResult.of(accepted);
    }

    private SessionStatus save(Context context, List<String> active, List<Job> waiting, int scored, int failed) {
        var old = status.get(context);
        var updated = new SessionStatus(old.sessionNumber(), active.isEmpty() && waiting.isEmpty(),
                old.graded() + scored, active.size(), waiting.size(), old.failed() + failed);
        queue.set(context, new Queue(active, waiting));
        status.set(context, updated);
        return updated;
    }

    // dex:group group-id:admission group-label:"Admission"
    // dex:explanation text:"Launch the first jobs using the grading slots reserved at session creation."
    final class LaunchFirstBatch implements Step<Job[]> {
        @Override
        public Class<Job[]> getInputType() {
            return Job[].class;
        }

        @Override
        public StepDecision execute(Context context, Job[] input) {
            var movements = new ArrayList<StepMovement<?>>();
            for (var job : input) {
                movements.add(StepMovement.of(StartGrading.class, job));
            }
            return StepDecision.goToMany(movements);
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Start the separately tracked grading job for a reserved slot."
    final class StartGrading implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public StepDecision execute(Context context, Job input) {
            var id = gradingId(input.gradingNumber());
            if (input.previousRunId() != null) {
                var latest = client.get().describeFlow(id);
                if (!input.previousRunId().equals(latest.getRunId())) {
                    var saved = client.get().getAttributes(id, gradingJob.job).get(gradingJob.job).orElseThrow();
                    if (input.operation().equals(saved.operation())) {
                        return StepDecision.goTo(AwaitGrading.class, new RunningGrade(input, latest.getRunId()));
                    }
                    // A delayed repeat was already superseded by a newer run.
                    return StepDecision.goTo(RecordGrading.class, new FinishedGrade(input, false));
                }
            }
            var reuse = input.previousRunId() == null ? IdReusePolicy.DISALLOW : IdReusePolicy.ALLOW_IF_NOT_RUNNING;
            var options = StartFlowOptions.newBuilder()
                    .requestId(input.operation())
                    .ignoreAlreadyStarted(true)
                    .idReusePolicy(reuse)
                    .addAttribute(gradingJob.job, input)
                    .build();
            var runId = client.get().startFlow(gradingJob, id, input, options);
            return StepDecision.goTo(AwaitGrading.class, new RunningGrade(input, runId));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Check the grading job until its run reaches a terminal state."
    final class AwaitGrading implements Step<RunningGrade> {
        @Override
        public Class<RunningGrade> getInputType() {
            return RunningGrade.class;
        }

        @Override
        public Wait waitFor(Context context, RunningGrade input) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1)));
        }

        @Override
        public StepDecision execute(Context context, RunningGrade input) {
            var run = client.get().describeFlow(gradingId(input.job().gradingNumber()));
            if (!input.runId().equals(run.getRunId())) {
                throw new IllegalStateException("Unexpected run for grading " + input.job().gradingNumber());
            }
            if (run.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(AwaitGrading.class, input);
            }
            return StepDecision.goTo(RecordGrading.class,
                    new FinishedGrade(input.job(), run.getStatus() == FlowStatus.COMPLETED));
        }
    }

    // dex:group group-id:admission group-label:"Admission"
    // dex:explanation text:"Record the outcome and hand the vacant slot to the next sheet or end the empty session."
    final class RecordGrading implements Step<FinishedGrade> {
        @Override
        public Class<FinishedGrade> getInputType() {
            return FinishedGrade.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(queue)).build();
        }

        @Override
        public StepDecision execute(Context context, FinishedGrade input) {
            var current = queue.get(context);
            var active = new ArrayList<>(current.active());
            var waiting = new ArrayList<>(current.waiting());
            active.remove(input.job().gradingNumber());
            var movements = new ArrayList<StepMovement<?>>();
            while (!waiting.isEmpty() && active.size() < MAX_GRADING) {
                // A regrade can queue before the previous run gives up its slot.
                var next = waiting.getFirst();
                if (active.contains(next.gradingNumber())) {
                    break;
                }
                waiting.removeFirst();
                active.add(next.gradingNumber());
                movements.add(StepMovement.of(StartGrading.class, next));
            }

            boolean initial = input.job().previousRunId() == null;
            var updated = save(context, active, waiting,
                    initial && input.scored() ? 1 : 0, initial && !input.scored() ? 1 : 0);
            if (updated.ended()) {
                return StepDecision.forceComplete(updated);
            }
            if (!movements.isEmpty()) {
                return StepDecision.goToMany(movements);
            }
            return StepDecision.deadEnd();
        }
    }
}
