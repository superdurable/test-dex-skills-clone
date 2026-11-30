package exam;

import io.superdurable.dex.*;
import exam.Models.*;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Supplier;

/**
 * One marking session. The session state (counts, waiting list, known sheets) lives in one Attribute;
 * every writer (the submit RPC and the Steps that finish a grading) holds the same lock on it.
 * Each of at most 10 "slots" is a chain of Steps: StartGrading -> AwaitGrading -> FinishGrading, and
 * FinishGrading either hands the slot to the next waiting sheet or ends the session when idle.
 */
public class SessionFlow implements Flow<SessionStart> {
    public static final int MAX_CONCURRENT = 10;
    public static final int MAX_WAITING = 2000;
    static final String STATE_NAME = "session-state";

    public final Attribute<SessionState> state = Attribute.define(STATE_NAME, SessionState.class);

    private final Supplier<Client> client;
    private final GradingFlow gradingFlow;
    private final OpenSession openSession = new OpenSession();
    private final StartGrading startGrading = new StartGrading();
    private final AwaitGrading awaitGrading = new AwaitGrading();
    private final FinishGrading finishGrading = new FinishGrading();

    public SessionFlow(Supplier<Client> client, GradingFlow gradingFlow) {
        this.client = client;
        this.gradingFlow = gradingFlow;
    }

    public static String gradingNumber(String sessionNumber, String sheetId) {
        return "G-" + sessionNumber + "-" + sheetId;
    }

    @Override
    public StepList<SessionStart> getSteps() {
        return StepList.startStep(openSession).otherSteps(startGrading, awaitGrading, finishGrading);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state);
    }

    /** Shared admission rule. Caller holds the state lock. Sheets that start at once are added to {@code start}. */
    static List<SheetResult> admit(SessionState s, List<Sheet> sheets, List<Sheet> start) {
        List<SheetResult> results = new ArrayList<>();
        for (Sheet sheet : sheets) {
            String number = gradingNumber(s.sessionNumber, sheet.sheetId());
            if (s.known.contains(sheet.sheetId())) {
                results.add(new SheetResult(sheet.sheetId(), "ALREADY_ACCEPTED", number));
            } else if (s.active < MAX_CONCURRENT) {
                s.known.add(sheet.sheetId());
                s.active++;
                start.add(sheet);
                results.add(new SheetResult(sheet.sheetId(), "ACCEPTED", number));
            } else if (s.waiting.size() < MAX_WAITING) {
                s.known.add(sheet.sheetId());
                s.waiting.add(sheet);
                results.add(new SheetResult(sheet.sheetId(), "ACCEPTED", number));
            } else {
                results.add(new SheetResult(sheet.sheetId(), "FULL", number));
            }
        }
        return results;
    }

    /** Stations send sheets by session number. Short, locked, no external calls. */
    @RPC(lockAttributes = {STATE_NAME})
    public RPCResult<SubmitResult> submitSheets(Context context, Models.SheetBatch batch) {
        List<Sheet> sheets = batch.sheets();
        SessionState s = state.get(context);
        if (s == null || "ENDED".equals(s.status)) {
            return RPCResult.of(new SubmitResult(true, List.of()));
        }
        List<Sheet> start = new ArrayList<>();
        List<SheetResult> results = admit(s, sheets, start);
        state.set(context, s);
        List<StepMovement<?>> movements = new ArrayList<>();
        for (Sheet sheet : start) {
            movements.add(StepMovement.of(StartGrading.class, sheet));
        }
        return RPCResult.of(new SubmitResult(false, results), movements);
    }

    // dex:group group-id:intake group-label:"Intake"
    // dex:explanation text:"Open the session with its first batch and start up to ten gradings."
    final class OpenSession implements Step<SessionStart> {
        @Override
        public Class<SessionStart> getInputType() {
            return SessionStart.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, SessionStart input) {
            SessionState s = new SessionState();
            s.sessionNumber = input.sessionNumber();
            List<Sheet> start = new ArrayList<>();
            admit(s, input.sheets(), start);
            state.set(context, s);
            if (start.isEmpty()) {
                s.status = "ENDED";
                state.set(context, s);
                return StepDecision.forceComplete("ENDED");
            }
            StepMovement<?>[] movements = start.stream()
                    .map(sheet -> StepMovement.of(StartGrading.class, sheet))
                    .toArray(StepMovement<?>[]::new);
            return StepDecision.goToMany(movements);
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Start the sheet's grading job under its own grading number."
    final class StartGrading implements Step<Sheet> {
        @Override
        public Class<Sheet> getInputType() {
            return Sheet.class;
        }

        @Override
        public StepDecision execute(Context context, Sheet sheet) {
            String number = gradingNumber(context.getFlowId().substring("session-".length()), sheet.sheetId());
            String session = context.getFlowId().substring("session-".length());
            GradingInput input = new GradingInput(number, session, sheet.sheetId(), sheet.candidateNumber());
            // Stable request ID: a retry of this Step attaches to the same grading run.
            String runId = client.get().startFlow(gradingFlow, number, input, StartFlowOptions.newBuilder()
                    .requestId("grade-" + context.getFlowId() + "-" + sheet.sheetId())
                    .ignoreAlreadyStarted(true)
                    .timeout(Duration.ofHours(12))
                    .timeoutPolicy(FlowTimeoutPolicy.FAIL)
                    .addAttribute(gradingFlow.gradingInput, input)
                    .build());
            return StepDecision.goTo(AwaitGrading.class, new Tracked(sheet, number, runId));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Check the grading run's status every few seconds until it has closed."
    final class AwaitGrading implements Step<Tracked> {
        @Override
        public Class<Tracked> getInputType() {
            return Tracked.class;
        }

        @Override
        public Wait waitFor(Context context, Tracked tracked) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(5)));
        }

        @Override
        public StepDecision execute(Context context, Tracked tracked) {
            FlowInfo info;
            try {
                info = client.get().describeFlow(tracked.gradingNumber());
            } catch (io.superdurable.dex.exceptions.FlowNotFoundException gone) {
                return StepDecision.goTo(FinishGrading.class, new Outcome(tracked.sheet(), false));
            }
            if (info.getRunId().equals(tracked.runId()) && info.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(AwaitGrading.class, tracked);
            }
            boolean graded = !info.getRunId().equals(tracked.runId()) || info.getStatus() == FlowStatus.COMPLETED;
            return StepDecision.goTo(FinishGrading.class, new Outcome(tracked.sheet(), graded));
        }
    }

    // dex:group group-id:intake group-label:"Intake"
    // dex:explanation text:"Count the result, give the slot to the next waiting sheet, or end an idle session."
    final class FinishGrading implements Step<Outcome> {
        @Override
        public Class<Outcome> getInputType() {
            return Outcome.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
        }

        @Override
        public StepDecision execute(Context context, Outcome outcome) {
            SessionState s = state.get(context);
            s.active--;
            if (outcome.graded()) {
                s.graded++;
            } else {
                s.failed++;
            }
            if (!s.waiting.isEmpty()) {
                Sheet next = s.waiting.remove(0);
                s.active++;
                state.set(context, s);
                return StepDecision.goTo(StartGrading.class, next);
            }
            if (s.active == 0) {
                // Same commit as the status change: a submit after this sees ENDED or a closed run.
                s.status = "ENDED";
                state.set(context, s);
                return StepDecision.forceComplete("ENDED");
            }
            state.set(context, s);
            return StepDecision.deadEnd();
        }
    }
}
