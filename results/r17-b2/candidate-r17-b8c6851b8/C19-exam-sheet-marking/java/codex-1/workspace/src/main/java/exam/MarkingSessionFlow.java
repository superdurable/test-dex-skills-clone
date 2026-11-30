package exam;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.AttributeMap;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowInfo;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.function.Supplier;

import exam.Marking.Admission;
import exam.Marking.AdmissionStatus;
import exam.Marking.SessionView;
import exam.Marking.Work;

public class MarkingSessionFlow implements Flow<Void> {
    static final int MAX_GRADING = 10;
    static final int MAX_WAITING = 2_000;

    public final Attribute<SessionState> state = Attribute.define("session-state", SessionState.class);
    public final Attribute<Work[]> waiting = Attribute.define("waiting", Work[].class);
    public final AttributeMap<Work> admissions = AttributeMap.define("admissions", Work.class);

    private final DispatchSheets dispatchSheets = new DispatchSheets();
    private final StartGrading startGrading = new StartGrading();
    private final RetryGradingStart retryGradingStart = new RetryGradingStart();
    private final TrackGrading trackGrading = new TrackGrading();
    private final HoldUncertainSlot holdUncertainSlot = new HoldUncertainSlot();
    private final FinishGrading finishGrading = new FinishGrading();

    private final Supplier<Client> dex;
    private final SheetGradingFlow grading;

    MarkingSessionFlow(Supplier<Client> dex, SheetGradingFlow grading) {
        this.dex = dex;
        this.grading = grading;
    }

    public record SessionState(SessionView view, List<String> active, boolean dispatcherPending,
                               boolean regradesOnly) {}
    public record TrackedRun(Work work, String runId, boolean firstCheck) {}
    public record FinishedWork(Work work, boolean graded) {}

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(dispatchSheets).otherSteps(startGrading, retryGradingStart,
                trackGrading, holdUncertainSlot, finishGrading);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, waiting, admissions);
    }

    StartFlowOptions startOptions(String sessionNumber, Work[] batch, boolean regradesOnly, String requestId) {
        SessionView view = new SessionView(sessionNumber, "OPEN", 0, 0, batch.length, 0);
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .addAttribute(state, new SessionState(view, List.of(), true, regradesOnly))
                .addAttribute(waiting, batch);
        for (Work work : batch) {
            options.addAttribute(admissions, work.requestId(), work);
        }
        return options.build();
    }

    @RPC(lockAttributes = {"session-state"})
    public RPCResult<Admission> admitSheet(Context context, Work work) {
        SessionState current = state.get(context);
        if (current.view().status().equals("CLOSED") || (current.regradesOnly() && !work.regrade())) {
            return RPCResult.of(new Admission(AdmissionStatus.CLOSED, null));
        }
        Work previouslyAccepted = admissions.get(context, work.requestId());
        if (previouslyAccepted != null) {
            AdmissionStatus result = work.equals(previouslyAccepted)
                    ? AdmissionStatus.ACCEPTED : AdmissionStatus.CONFLICT;
            return RPCResult.of(new Admission(result, work.gradingNumber()));
        }
        Work[] queue = waiting.get(context);
        if (queue.length == MAX_WAITING) {
            return RPCResult.of(new Admission(AdmissionStatus.FULL, null));
        }

        Work[] updated = java.util.Arrays.copyOf(queue, queue.length + 1);
        updated[queue.length] = work;
        boolean schedule = !current.dispatcherPending()
                && current.active().size() < MAX_GRADING
                && !current.active().contains(work.gradingNumber());
        waiting.set(context, updated);
        admissions.set(context, work.requestId(), work);
        update(context, current, current.active(), updated.length, current.dispatcherPending() || schedule,
                0, 0, "OPEN");
        Admission accepted = new Admission(AdmissionStatus.ACCEPTED, work.gradingNumber());
        if (schedule) {
            return RPCResult.of(accepted, StepMovement.of(DispatchSheets.class, null));
        }
        return RPCResult.of(accepted);
    }

    private SessionView update(Context context, SessionState previous, List<String> active, int queued,
                               boolean dispatcherPending, int graded, int failed, String status) {
        SessionView view = new SessionView(previous.view().sessionNumber(), status,
                previous.view().graded() + graded, active.size(), queued, previous.view().failed() + failed);
        state.set(context, new SessionState(view, active, dispatcherPending, previous.regradesOnly()));
        return view;
    }

    // dex:group group-id:dispatch group-label:"Dispatch sheets"
    // dex:explanation text:"Reserve up to ten slots and dispatch the oldest eligible sheets."
    final class DispatchSheets implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            SessionState current = state.get(context);
            List<String> active = new ArrayList<>(current.active());
            var busy = new HashSet<>(active);
            List<Work> remaining = new ArrayList<>();
            List<StepMovement<Work>> launches = new ArrayList<>();
            for (Work work : waiting.get(context)) {
                if (active.size() < MAX_GRADING && busy.add(work.gradingNumber())) {
                    active.add(work.gradingNumber());
                    launches.add(StepMovement.of(StartGrading.class, work));
                } else {
                    remaining.add(work);
                }
            }
            waiting.set(context, remaining.toArray(Work[]::new));
            update(context, current, active, remaining.size(), false, 0, 0, "OPEN");
            if (launches.isEmpty()) {
                return StepDecision.deadEnd();
            }
            return StepDecision.goToMany(launches);
        }
    }

    // dex:group group-id:grade group-label:"Run grading jobs"
    // dex:explanation text:"Start an independent grading run using the reservation's stable request ID."
    final class StartGrading implements Step<Work> {
        @Override
        public Class<Work> getInputType() {
            return Work.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .onExecuteFailureProceedTo(RetryGradingStart.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Work work) {
            String runId;
            try {
                runId = dex.get().startFlow(grading, work.gradingNumber(), null, StartFlowOptions.newBuilder()
                        .idReusePolicy(work.regrade() ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW)
                        .requestId(work.requestId())
                        .ignoreAlreadyStarted(true)
                        .addAttribute(grading.grading, SheetGradingFlow.initialView(work))
                        .build());
            } catch (FlowAlreadyStartedException conflict) {
                throw new IllegalStateException("Grading number already belongs to another start", conflict);
            }
            return StepDecision.goTo(TrackGrading.class, new TrackedRun(work, runId, true));
        }
    }

    // dex:group group-id:grade group-label:"Run grading jobs"
    // dex:explanation text:"Retry the same grading start after a temporary Dex failure."
    final class RetryGradingStart implements Step<Work> {
        @Override
        public Class<Work> getInputType() {
            return Work.class;
        }

        @Override
        public Wait waitFor(Context context, Work work) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(10)));
        }

        @Override
        public StepDecision execute(Context context, Work work) {
            return StepDecision.goTo(StartGrading.class, work);
        }
    }

    // dex:group group-id:grade group-label:"Run grading jobs"
    // dex:explanation text:"Check the grading run's final status before returning its slot."
    final class TrackGrading implements Step<TrackedRun> {
        @Override
        public Class<TrackedRun> getInputType() {
            return TrackedRun.class;
        }

        @Override
        public Wait waitFor(Context context, TrackedRun tracked) {
            Duration delay = tracked.firstCheck() ? Duration.ofMillis(250) : Duration.ofSeconds(2);
            return Wait.until(Timer.byDuration(delay));
        }

        @Override
        public StepDecision execute(Context context, TrackedRun tracked) {
            Work work = tracked.work();
            Client client = dex.get();
            FlowInfo info;
            try {
                info = client.describeFlow(work.gradingNumber());
            } catch (FlowNotFoundException missing) {
                return StepDecision.goTo(HoldUncertainSlot.class, work);
            }
            // This scheduler is the sole starter and still holds this grading number.
            if (!tracked.runId().equals(info.getRunId())) {
                return StepDecision.goTo(HoldUncertainSlot.class, work);
            }
            if (info.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(TrackGrading.class, new TrackedRun(work, tracked.runId(), false));
            }
            if (info.getStatus() != FlowStatus.COMPLETED) {
                return StepDecision.goTo(HoldUncertainSlot.class, work);
            }
            boolean graded = client.getAttributes(work.gradingNumber(), grading.grading).get(grading.grading)
                    .map(view -> view.status().equals("GRADED"))
                    .orElse(false);
            return StepDecision.goTo(FinishGrading.class, new FinishedWork(work, graded));
        }
    }

    // dex:group group-id:grade group-label:"Run grading jobs"
    // dex:explanation text:"Wait out the scoring window if the grading run stopped unexpectedly."
    final class HoldUncertainSlot implements Step<Work> {
        @Override
        public Class<Work> getInputType() {
            return Work.class;
        }

        @Override
        public Wait waitFor(Context context, Work work) {
            return Wait.until(Timer.byDuration(ScoringService.CALL_LIMIT));
        }

        @Override
        public StepDecision execute(Context context, Work work) {
            return StepDecision.goTo(FinishGrading.class, new FinishedWork(work, false));
        }
    }

    // dex:group group-id:finish group-label:"Record progress"
    // dex:explanation text:"Release the slot, record the outcome, and close a drained marking session."
    final class FinishGrading implements Step<FinishedWork> {
        @Override
        public Class<FinishedWork> getInputType() {
            return FinishedWork.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }

        @Override
        public StepDecision execute(Context context, FinishedWork finished) {
            SessionState current = state.get(context);
            List<String> active = new ArrayList<>(current.active());
            if (!active.remove(finished.work().gradingNumber())) {
                throw new IllegalStateException("No active grading reservation");
            }
            Work[] queue = Objects.requireNonNull(waiting.get(context));
            int graded = !finished.work().regrade() && finished.graded() ? 1 : 0;
            int failed = !finished.work().regrade() && !finished.graded() ? 1 : 0;
            if (queue.length == 0 && active.isEmpty() && !current.regradesOnly()) {
                SessionView finalView = update(context, current, active, 0, false, graded, failed, "CLOSED");
                return StepDecision.forceComplete(finalView);
            }

            boolean schedule = !current.dispatcherPending() && queue.length > 0;
            update(context, current, active, queue.length, current.dispatcherPending() || schedule,
                    graded, failed, "OPEN");
            if (schedule) {
                return StepDecision.goTo(DispatchSheets.class, null);
            }
            return StepDecision.deadEnd();
        }
    }
}
