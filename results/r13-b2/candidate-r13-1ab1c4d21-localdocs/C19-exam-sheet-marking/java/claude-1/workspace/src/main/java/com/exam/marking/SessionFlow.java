package com.exam.marking;

import com.exam.marking.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.function.Supplier;

/**
 * One marking session. Long-lived parent: the scanning stations submit sheets through
 * {@link #submitSheet}; MAX_CONCURRENT worker Steps each grade one sheet at a time (each sheet is
 * a top-level GradingFlow); the session completes by itself when nothing waits or is graded.
 */
public class SessionFlow implements Flow<SessionStart> {
    public static final int MAX_CONCURRENT = 10;
    public static final int MAX_WAITING = 2000;
    private static final int CHANNEL_LIMIT = 1000; // Dex limit of pending messages per Channel

    public final Attribute<Counts> counts = Attribute.define("session-counts", Counts.class);
    /** sheet key -> grading number; only for duplicate detection. */
    public final AttributeMap<String> sheets = AttributeMap.define("session-sheets", String.class);
    // The waiting list is split over two Channels because one Channel holds at most 1000 messages.
    public final Channel<Sheet> waitingA = Channel.define("waiting-a", Sheet.class);
    public final Channel<Sheet> waitingB = Channel.define("waiting-b", Sheet.class);

    private final GradingFlow gradingFlow;
    private volatile Supplier<Client> client = () -> { throw new IllegalStateException("client not bound"); };

    private final OpenSession openSession = new OpenSession();
    private final WorkerLoop workerLoop = new WorkerLoop();
    private final GradeSheet gradeSheet = new GradeSheet();
    private final RecoverSheet recoverSheet = new RecoverSheet();
    private final FinishSheet finishSheet = new FinishSheet();

    public SessionFlow(GradingFlow gradingFlow) {
        this.gradingFlow = gradingFlow;
    }

    /** Gives the Steps the Client they use to start and watch grading Flows. */
    public void bindClient(Supplier<Client> c) {
        this.client = c;
    }

    @Override
    public StepList<SessionStart> getSteps() {
        return StepList.startStep(openSession).otherSteps(workerLoop, gradeSheet, recoverSheet, finishSheet);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(counts, sheets, waitingA, waitingB);
    }

    public static String gradingNumber(String sessionNumber, String sheetId) {
        return "G-" + sessionNumber + "-" + sheetId;
    }

    /** Map instance keys may not contain '/'. */
    public static String sheetKey(String sheetId) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(sheetId.getBytes(StandardCharsets.UTF_8));
    }

    /** Flow ID is "session-" + session number. */
    static String sessionNumber(Context context) {
        return context.getFlowId().substring("session-".length());
    }

    private static Counts c(Counts x) {
        return x == null ? Counts.ZERO : x;
    }

    // ---- RPCs ----

    /** Station write path. Locks the counts, so it either runs or fails at once with a lock conflict. */
    @RPC(lockAttributes = {"session-counts"})
    public RPCResult<SubmitResult> submitSheet(Context context, Sheet sheet) {
        String key = sheetKey(sheet.sheetId());
        if (sheets.get(context, key) != null) {
            return RPCResult.of(SubmitResult.DUPLICATE); // already accepted earlier
        }
        Counts cur = c(counts.get(context));
        if (cur.waiting() >= MAX_WAITING) {
            return RPCResult.of(SubmitResult.FULL);
        }
        if (waitingA.size(context) < CHANNEL_LIMIT) {
            waitingA.publish(context, sheet);
        } else {
            waitingB.publish(context, sheet);
        }
        sheets.set(context, key, gradingNumber(sessionNumber(context), sheet.sheetId()));
        counts.set(context, new Counts(cur.waiting() + 1, cur.grading(), cur.graded(), cur.failed()));
        return RPCResult.of(SubmitResult.ACCEPTED);
    }

    // ---- Steps ----

    // dex:group group-id:intake group-label:"Intake"
    // dex:explanation text:"Queue the first batch of sheets and start the grading workers."
    final class OpenSession implements Step<SessionStart> {
        @Override
        public Class<SessionStart> getInputType() {
            return SessionStart.class;
        }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, SessionStart start) {
            int n = 0;
            Set<String> seen = new HashSet<>();
            for (Sheet s : start.sheets()) {
                if (!seen.add(s.sheetId())) continue;
                if (n < CHANNEL_LIMIT) waitingA.publish(context, s); else waitingB.publish(context, s);
                sheets.set(context, sheetKey(s.sheetId()), gradingNumber(start.sessionNumber(), s.sheetId()));
                n++;
            }
            counts.set(context, new Counts(n, 0, 0, 0));
            if (n == 0) {
                return StepDecision.gracefulComplete(Counts.ZERO); // nothing to grade: the session ends at once
            }
            StepMovement<?>[] workers = new StepMovement<?>[MAX_CONCURRENT];
            for (int i = 0; i < MAX_CONCURRENT; i++) {
                workers[i] = StepMovement.of(WorkerLoop.class, i);
            }
            return StepDecision.goToMany(workers);
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"One of ten workers takes the next waiting sheet and marks it as being graded."
    final class WorkerLoop implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(counts)).build();
        }

        @Override
        public Wait waitFor(Context context, Integer worker) {
            return Wait.anyOf(waitingA.forOne(), waitingB.forOne());
        }

        @Override
        public StepDecision execute(Context context, Integer worker) {
            List<Sheet> got = waitingA.getConditionResults(context);
            if (got == null || got.isEmpty()) got = waitingB.getConditionResults(context);
            Sheet sheet = got.get(0);
            Counts cur = c(counts.get(context));
            counts.set(context, new Counts(cur.waiting() - 1, cur.grading() + 1, cur.graded(), cur.failed()));
            return StepDecision.goTo(GradeSheet.class, new Assignment(worker, sheet));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Start the sheet's grading job and wait until it ends."
    final class GradeSheet implements Step<Assignment> {
        @Override
        public Class<Assignment> getInputType() {
            return Assignment.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofHours(10))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(10).totalDuration(Duration.ofHours(12)).build())
                    .onExecuteFailureProceedTo(RecoverSheet.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Assignment a) {
            String gradingNumber = gradingNumber(sessionNumber(context), a.sheet().sheetId());
            GradingRequest req = new GradingRequest(gradingNumber, sessionNumber(context),
                    a.sheet().sheetId(), a.sheet().candidateNumber());
            Client cl = client.get();
            try {
                // Same request ID on every repeat: the start is idempotent.
                cl.startFlow(gradingFlow, gradingNumber, req, StartFlowOptions.newBuilder()
                        .requestId(gradingNumber + "-session-start")
                        .ignoreAlreadyStarted(true)
                        .timeout(Duration.ofHours(8))
                        .addAttribute(gradingFlow.record, GradingFlow.scoringRecord(req))
                        .build());
            } catch (FlowAlreadyStartedException other) {
                // Someone (a regrade) already runs this grading number; just wait for it.
            }
            while (true) {
                if (context.isCancellationRequested()) return StepDecision.deadEnd();
                try {
                    FlowResult r = cl.waitForFlow(gradingNumber, Duration.ofSeconds(20));
                    return StepDecision.goTo(FinishSheet.class,
                            new Finish(a.worker(), r.getStatus() == FlowStatus.COMPLETED));
                } catch (LongPollTimeoutException stillRunning) {
                    context.recordHeartbeat(1);
                }
            }
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Count the sheet as not graded when its grading job cannot be followed."
    final class RecoverSheet implements Step<Assignment> {
        @Override
        public Class<Assignment> getInputType() {
            return Assignment.class;
        }

        @Override
        public StepDecision execute(Context context, Assignment a) {
            return StepDecision.goTo(FinishSheet.class, new Finish(a.worker(), false));
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Count the finished sheet and end the session when nothing is left."
    final class FinishSheet implements Step<Finish> {
        @Override
        public Class<Finish> getInputType() {
            return Finish.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(counts)).build();
        }

        @Override
        public StepDecision execute(Context context, Finish f) {
            Counts cur = c(counts.get(context));
            Counts next = new Counts(cur.waiting(), cur.grading() - 1,
                    cur.graded() + (f.graded() ? 1 : 0), cur.failed() + (f.graded() ? 0 : 1));
            counts.set(context, next);
            StepMovement<Integer> again = StepMovement.of(WorkerLoop.class, f.worker());
            if (next.waiting() == 0 && next.grading() == 0) {
                // Completes only if no message is pending; RPCs take the same lock, so an accepted
                // sheet is either counted here (no end) or arrives after the end and is refused.
                return StepDecision.forceCompleteIfChannelsEmpty(next, again, waitingA, waitingB);
            }
            return StepDecision.goTo(WorkerLoop.class, f.worker());
        }
    }
}
