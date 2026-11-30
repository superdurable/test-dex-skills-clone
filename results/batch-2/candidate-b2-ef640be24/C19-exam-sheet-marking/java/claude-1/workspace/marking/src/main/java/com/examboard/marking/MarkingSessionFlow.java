package com.examboard.marking;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Wait;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * One marking session: one durable run, Flow ID {@code marking-session-<session number>}.
 *
 * <p>Lifecycle: the first batch of sheets starts the session. Stations add sheets through
 * {@link #submitSheets} while it is open. {@link DispatchSheets} keeps at most
 * {@link #MAX_CONCURRENT_GRADINGS} sheets in grading (one {@link SheetGradingFlow} each) and ends
 * the session when no sheet is waiting and none is being graded.
 *
 * <p>Counting rules (all four counters change only under the {@code waiting-count} and
 * {@code next-sequence} lock, or, for the grading side, only inside the single DispatchSheets loop):
 * waiting = accepted and not yet handed to grading; grading = {@code active-gradings} size;
 * graded and failed only grow.
 */
public class MarkingSessionFlow implements Flow<MarkingSessionFlow.StartSession> {

    /** Scoring license limit: sheets of one session graded at the same time. */
    public static final int MAX_CONCURRENT_GRADINGS = 10;
    /** Sheets of one session that may wait for grading at the same time. */
    public static final int MAX_WAITING_SHEETS = 2000;

    private static final String WAITING_COUNT = "waiting-count";
    private static final String NEXT_SEQUENCE = "next-sequence";

    public static String flowId(String sessionNumber) {
        return "marking-session-" + sessionNumber;
    }

    public static String gradingNumber(String sessionFlowId, long sequence) {
        return sessionFlowId + "-sheet-" + sequence;
    }

    // ---- DTOs ------------------------------------------------------------------------------

    /** A scanned answer sheet as a station sends it. */
    public record Sheet(String sheetId, String stationId, String scanUri) {
    }

    /** Start input: the session number and the first batch of sheets. */
    public record StartSession(String sessionNumber, List<Sheet> firstBatch) {
    }

    public record SubmitSheets(List<Sheet> sheets) {
    }

    public enum SheetOutcome {
        /** The sheet is accepted and will be graded. */
        ACCEPTED,
        /** The session already holds the maximum of waiting sheets: send again later. */
        SEND_LATER,
        /** The sheet has no sheet ID. */
        INVALID_SHEET,
        /** The session has ended: the sheet is refused. */
        SESSION_ENDED,
        /** No session has this number. */
        UNKNOWN_SESSION
    }

    public record SheetReceipt(String sheetId, SheetOutcome outcome, String gradingNumber) {
    }

    public record SubmitSheetsResult(List<SheetReceipt> receipts) {
    }

    /** A sheet that is accepted and waits for a grading slot. */
    public record SheetMessage(String gradingNumber, Sheet sheet) {
    }

    /** Sent by a grading job when it is done. {@code graded} is false when scoring gave up. */
    public record SheetFinished(String sessionNumber, String gradingNumber, boolean graded) {
    }

    public record SessionRef(String sessionNumber) {
    }

    public record SessionSummary(String sessionNumber, long graded, long failed) {
    }

    // ---- Persistence -----------------------------------------------------------------------

    public final Attribute<Long> waitingCount = Attribute.define(WAITING_COUNT, Long.class);
    public final Attribute<Long> gradingCount = Attribute.define("grading-count", Long.class);
    public final Attribute<Long> gradedCount = Attribute.define("graded-count", Long.class);
    public final Attribute<Long> failedCount = Attribute.define("failed-count", Long.class);
    public final Attribute<Long> nextSequence = Attribute.define(NEXT_SEQUENCE, Long.class);
    public final Attribute<ActiveGradings> activeGradings = Attribute.define("active-gradings", ActiveGradings.class);

    public final Channel<SheetMessage> sheets = Channel.define("sheets-waiting", SheetMessage.class);
    public final Channel<SheetFinished> finished = Channel.define("sheets-finished", SheetFinished.class);

    /** Grading numbers currently in grading; never more than {@link #MAX_CONCURRENT_GRADINGS}. */
    public record ActiveGradings(List<String> gradingNumbers) {
    }

    // ---- Wiring ----------------------------------------------------------------------------

    private final GradingLauncher launcher;
    private final AdmitFirstBatch admitFirstBatch = new AdmitFirstBatch();
    private final DispatchSheets dispatchSheets = new DispatchSheets();

    public MarkingSessionFlow(GradingLauncher launcher) {
        this.launcher = launcher;
    }

    /** Starts the grading job of one accepted sheet. Must be idempotent per grading number. */
    public interface GradingLauncher {
        void startGrading(String sessionNumber, SheetMessage sheet);
    }

    @Override
    public StepList<StartSession> getSteps() {
        return StepList.startStep(admitFirstBatch).otherSteps(dispatchSheets);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(waitingCount, gradingCount, gradedCount, failedCount, nextSequence,
                activeGradings, sheets, finished);
    }

    // ---- Steps -----------------------------------------------------------------------------

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Queue the first batch of sheets for grading."
    final class AdmitFirstBatch implements Step<StartSession> {
        @Override
        public Class<StartSession> getInputType() {
            return StartSession.class;
        }

        @Override
        public StepDecision execute(Context context, StartSession start) {
            // The counters already cover this batch (set as initial Attributes at start), so a
            // station cannot take its capacity before it is queued here.
            long sequence = 1;
            for (Sheet sheet : start.firstBatch()) {
                sheets.publish(context, new SheetMessage(gradingNumber(context.getFlowId(), sequence++), sheet));
            }
            return StepDecision.goTo(DispatchSheets.class, new SessionRef(start.sessionNumber()));
        }
    }

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Hand waiting sheets to grading within the license limit, count finished sheets, and end the session when it is idle."
    final class DispatchSheets implements Step<SessionRef> {
        @Override
        public Class<SessionRef> getInputType() {
            return SessionRef.class;
        }

        @Override
        public Wait waitFor(Context context, SessionRef session) {
            // Only this Step changes the active set, so the free slots read here are exact.
            long free = MAX_CONCURRENT_GRADINGS - activeOf(context).size();
            if (free > 0) {
                return Wait.anyOf(sheets.range(1, (int) free), finished.atLeast(1));
            }
            return Wait.until(finished.atLeast(1));
        }

        @Override
        public StepDecision execute(Context context, SessionRef session) {
            List<String> active = activeOf(context);
            long waiting = orZero(waitingCount.get(context));
            long graded = orZero(gradedCount.get(context));
            long failed = orZero(failedCount.get(context));

            for (SheetFinished done : finished.getConditionResults(context)) {
                // Idempotent: a repeated report of the same grading number changes nothing.
                if (active.remove(done.gradingNumber())) {
                    if (done.graded()) {
                        graded++;
                    } else {
                        failed++;
                    }
                }
            }
            for (SheetMessage message : sheets.getConditionResults(context)) {
                launcher.startGrading(session.sessionNumber(), message);
                active.add(message.gradingNumber());
                waiting--;
            }

            waitingCount.set(context, waiting);
            gradingCount.set(context, (long) active.size());
            gradedCount.set(context, graded);
            failedCount.set(context, failed);
            activeGradings.set(context, new ActiveGradings(active));

            if (waiting == 0 && active.isEmpty()) {
                // Ends the session only if no sheet is pending in either Channel at commit time.
                // A sheet accepted at this moment keeps the session open and is graded.
                return StepDecision.forceCompleteIfChannelsEmpty(
                        new SessionSummary(session.sessionNumber(), graded, failed),
                        StepMovement.of(DispatchSheets.class, session),
                        sheets, finished);
            }
            return StepDecision.goTo(DispatchSheets.class, session);
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofSeconds(30))
                            .maximumAttempts(10)
                            .totalDuration(Duration.ofMinutes(10))
                            .build())
                    .addExecuteLock(AttributeLock.of(waitingCount))
                    .addExecuteLock(AttributeLock.of(nextSequence))
                    .build();
        }
    }

    private List<String> activeOf(Context context) {
        ActiveGradings active = activeGradings.get(context);
        return active == null ? new ArrayList<>() : new ArrayList<>(active.gradingNumbers());
    }

    private static long orZero(Long value) {
        return value == null ? 0L : value;
    }

    // ---- RPCs ------------------------------------------------------------------------------

    /**
     * Station entry point. Accepts sheets in order while fewer than {@link #MAX_WAITING_SHEETS} wait;
     * the rest get SEND_LATER. A closed session rejects the call before this handler runs.
     */
    @RPC(lockAttributes = {WAITING_COUNT, NEXT_SEQUENCE})
    public RPCResult<SubmitSheetsResult> submitSheets(Context context, SubmitSheets request) {
        long waiting = orZero(waitingCount.get(context));
        long sequence = orZero(nextSequence.get(context));
        List<SheetReceipt> receipts = new ArrayList<>();
        for (Sheet sheet : request.sheets()) {
            if (sheet == null || sheet.sheetId() == null || sheet.sheetId().isBlank()) {
                receipts.add(new SheetReceipt(sheet == null ? null : sheet.sheetId(), SheetOutcome.INVALID_SHEET, null));
            } else if (waiting >= MAX_WAITING_SHEETS) {
                receipts.add(new SheetReceipt(sheet.sheetId(), SheetOutcome.SEND_LATER, null));
            } else {
                String number = gradingNumber(context.getFlowId(), ++sequence);
                sheets.publish(context, new SheetMessage(number, sheet));
                waiting++;
                receipts.add(new SheetReceipt(sheet.sheetId(), SheetOutcome.ACCEPTED, number));
            }
        }
        waitingCount.set(context, waiting);
        nextSequence.set(context, sequence);
        return RPCResult.of(new SubmitSheetsResult(receipts));
    }

    /** Called by a grading job when it is done. Only publishes; DispatchSheets does the counting. */
    @RPC
    public void recordSheetFinished(Context context, SheetFinished report) {
        finished.publish(context, report);
    }

    // dex:field attribute-key:waiting-count value-type:int64 editable:false description:"Sheets accepted and waiting for grading"
    // dex:field attribute-key:grading-count value-type:int64 editable:false description:"Sheets being graded"
    // dex:field attribute-key:graded-count value-type:int64 editable:false description:"Sheets graded"
    // dex:field attribute-key:failed-count value-type:int64 editable:false description:"Sheets scoring gave up on"
    @RPC(name = "GetDexSummary")
    public RPCResult<Map<String, Object>> getDexSummary(Context context) {
        return RPCResult.of(Map.of(
                "waiting-count", orZero(waitingCount.get(context)),
                "grading-count", orZero(gradingCount.get(context)),
                "graded-count", orZero(gradedCount.get(context)),
                "failed-count", orZero(failedCount.get(context))));
    }

    // dex:field attribute-key:waiting-count value-type:int64 editable:false description:"Sheets accepted and waiting for grading"
    // dex:field attribute-key:grading-count value-type:int64 editable:false description:"Sheets being graded"
    // dex:field attribute-key:graded-count value-type:int64 editable:false description:"Sheets graded"
    // dex:field attribute-key:failed-count value-type:int64 editable:false description:"Sheets scoring gave up on"
    @RPC(name = "GetDexDisplay")
    public RPCResult<Map<String, Object>> getDexDisplay(Context context) {
        return RPCResult.of(Map.of(
                "waiting-count", orZero(waitingCount.get(context)),
                "grading-count", orZero(gradingCount.get(context)),
                "graded-count", orZero(gradedCount.get(context)),
                "failed-count", orZero(failedCount.get(context))));
    }
}
