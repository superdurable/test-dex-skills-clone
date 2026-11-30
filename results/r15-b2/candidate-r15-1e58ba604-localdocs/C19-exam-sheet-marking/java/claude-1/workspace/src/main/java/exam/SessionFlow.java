package exam;

import exam.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.LongPollTimeoutException;

import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;

/**
 * One marking session. Waiting sheets live in two Channels (1000 each = 2000 waiting). Ten
 * worker slots (the license limit) each take one waiting sheet, start its grading job, and
 * wait for it. The session ends itself when the last slot finds nothing waiting and
 * nothing being graded (checked atomically with forceCompleteIfChannelsEmpty).
 */
public class SessionFlow implements Flow<SessionStart> {
    public static final int SLOTS = 10;
    public static final int CHANNEL_CAPACITY = 1000;
    public static final int MAX_WAITING = 2 * CHANNEL_CAPACITY;

    public static final String WAITING = "WAITING";
    public static final String GRADING = "GRADING";
    public static final String GRADED = "GRADED";
    public static final String FAILED = "FAILED";

    public static final String OUTCOME_ACCEPTED = "ACCEPTED";
    public static final String OUTCOME_DUPLICATE = "ALREADY_ACCEPTED";
    public static final String OUTCOME_FULL = "FULL";

    /** Per-sheet record, one map instance per sheet. */
    public final AttributeMap<SheetRecord> sheets = AttributeMap.define("sheets", SheetRecord.class);
    public final Channel<Sheet> waitingA = Channel.define("waiting-a", Sheet.class);
    public final Channel<Sheet> waitingB = Channel.define("waiting-b", Sheet.class);
    /** One token per sheet being graded; keeps the "nothing in progress" check atomic. */
    public final Channel<String> inProgress = Channel.define("in-progress", String.class);

    private final AtomicReference<Client> clientRef;
    private final GradingFlow gradingFlow;

    private final OpenSession openSession = new OpenSession();
    private final TakeNextSheet takeNextSheet = new TakeNextSheet();
    private final AwaitGrading awaitGrading = new AwaitGrading();

    public SessionFlow(AtomicReference<Client> clientRef, GradingFlow gradingFlow) {
        this.clientRef = clientRef;
        this.gradingFlow = gradingFlow;
    }

    public static String key(String id) {
        return URLEncoder.encode(id, StandardCharsets.UTF_8);
    }

    public static String sessionFlowId(String sessionNumber) {
        return "session-" + key(sessionNumber);
    }

    public static String gradingNumber(String sessionNumber, String sheetId) {
        return "grading-" + key(sessionNumber) + "-" + key(sheetId);
    }

    @Override
    public StepList<SessionStart> getSteps() {
        return StepList.startStep(openSession).otherSteps(takeNextSheet, awaitGrading);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(sheets, waitingA, waitingB, inProgress);
    }

    // ---------------------------------------------------------------- RPCs

    /** Admission of one sheet. Invoked with a lock and load on the sheet's own map instance. */
    @RPC
    public RPCResult<SubmitResult> submitSheet(Context context, Sheet sheet) {
        String k = key(sheet.sheetId());
        if (sheets.get(context, k) != null) {
            return RPCResult.of(new SubmitResult(OUTCOME_DUPLICATE));
        }
        int a = waitingA.size(context);
        int b = waitingB.size(context);
        if (a >= CHANNEL_CAPACITY && b >= CHANNEL_CAPACITY) {
            return RPCResult.of(new SubmitResult(OUTCOME_FULL));
        }
        sheets.set(context, k, new SheetRecord(sheet.sheetId(), sheet.candidateNumber(), WAITING, null, null));
        (a <= b ? waitingA : waitingB).publish(context, sheet);
        return RPCResult.of(new SubmitResult(OUTCOME_ACCEPTED));
    }

    /** Read-only counts, from one committed snapshot. */
    @RPC(loadAttributeMaps = {"sheets"})
    public RPCResult<SessionStatus> getSessionStatus(Context context) {
        int graded = 0, failed = 0, grading = 0, waiting = 0;
        List<String> keys = sheets.getAllInstanceKeys(context);
        for (String k : keys) {
            SheetRecord r = sheets.get(context, k);
            if (r == null) continue;
            switch (r.status()) {
                case GRADED -> graded++;
                case FAILED -> failed++;
                case GRADING -> grading++;
                default -> waiting++;
            }
        }
        return RPCResult.of(new SessionStatus(null, null, graded, failed, grading, waiting, keys.size()));
    }

    // ---------------------------------------------------------------- Steps

    // dex:group group-id:open group-label:"Open"
    // dex:explanation text:"Queue the first batch of sheets and start the ten grading slots."
    final class OpenSession implements Step<SessionStart> {
        @Override
        public Class<SessionStart> getInputType() {
            return SessionStart.class;
        }

        @Override
        public StepDecision execute(Context context, SessionStart start) {
            Set<String> seen = new HashSet<>();
            int n = 0;
            if (start.sheets() != null) {
                for (Sheet s : start.sheets()) {
                    if (!seen.add(key(s.sheetId()))) continue;
                    sheets.set(context, key(s.sheetId()),
                            new SheetRecord(s.sheetId(), s.candidateNumber(), WAITING, null, null));
                    (n % 2 == 0 ? waitingA : waitingB).publish(context, s);
                    n++;
                }
            }
            if (n == 0) {
                return StepDecision.forceComplete("ENDED");
            }
            List<StepMovement<?>> slots = new ArrayList<>();
            for (int i = 0; i < SLOTS; i++) {
                slots.add(StepMovement.of(TakeNextSheet.class, i));
            }
            return StepDecision.goToMany(slots);
        }
    }

    // dex:group group-id:grade group-label:"Grade"
    // dex:explanation text:"A free slot takes the next waiting sheet and starts its grading job."
    final class TakeNextSheet implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public Wait waitFor(Context context, Integer slot) {
            return Wait.anyOf(waitingA.forOne(), waitingB.forOne());
        }

        @Override
        public StepDecision execute(Context context, Integer slot) {
            List<Sheet> got = new ArrayList<>(waitingA.getConditionResults(context));
            got.addAll(waitingB.getConditionResults(context));
            Sheet sheet = got.get(0);
            String number = gradingNumber(contextSession(context), sheet.sheetId());
            GradingRequest request = new GradingRequest(contextSession(context), sheet.sheetId(), sheet.candidateNumber());
            // Idempotent start: the grading number is the Flow ID, the request ID is derived from it.
            StartFlowOptions options = gradingFlow.initialAttributes(StartFlowOptions.newBuilder(), request)
                    .requestId("start-" + number)
                    .ignoreAlreadyStarted(true)
                    .build();
            clientRef.get().startFlow(gradingFlow, number, request, options);
            sheets.set(context, key(sheet.sheetId()),
                    new SheetRecord(sheet.sheetId(), sheet.candidateNumber(), GRADING, number, null));
            inProgress.publish(context, number);
            return StepDecision.goTo(AwaitGrading.class,
                    new GradingTask(slot, sheet.sheetId(), sheet.candidateNumber(), number));
        }
    }

    // dex:group group-id:grade group-label:"Grade"
    // dex:explanation text:"Wait for the grading job's own run status, record the result, then end the session if idle."
    final class AwaitGrading implements Step<GradingTask> {
        @Override
        public Class<GradingTask> getInputType() {
            return GradingTask.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofHours(10))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .build();
        }

        @Override
        public Wait waitFor(Context context, GradingTask task) {
            // Consumed token stays "in progress" until this Execute commits.
            return Wait.until(inProgress.forOne());
        }

        @Override
        public StepDecision execute(Context context, GradingTask task) {
            FlowResult result;
            while (true) {
                if (context.isCancellationRequested()) {
                    return StepDecision.deadEnd();
                }
                try {
                    // The child's run status is the source of truth for how it ended.
                    result = clientRef.get().waitForFlow(task.gradingNumber(), Duration.ofSeconds(30));
                    break;
                } catch (LongPollTimeoutException stillRunning) {
                    context.recordHeartbeat(task.gradingNumber());
                }
            }
            Double score = null;
            boolean graded = result.getStatus() == FlowStatus.COMPLETED;
            if (graded) {
                try {
                    score = result.getSingleOutput(Double.class);
                } catch (RuntimeException ignored) {
                    // score stays unknown; the grading job holds it
                }
            }
            sheets.set(context, key(task.sheetId()), new SheetRecord(task.sheetId(), task.candidateNumber(),
                    graded ? GRADED : FAILED, task.gradingNumber(), score));
            return StepDecision.forceCompleteIfChannelsEmpty(
                    "ENDED",
                    StepMovement.of(TakeNextSheet.class, task.slot()),
                    waitingA, waitingB, inProgress);
        }
    }

    private static String contextSession(Context context) {
        String id = context.getFlowId();
        String encoded = id.substring("session-".length());
        return java.net.URLDecoder.decode(encoded, StandardCharsets.UTF_8);
    }
}
