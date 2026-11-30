package com.examboard.marking;

import com.examboard.marking.MarkingSessionFlow.SheetFinished;
import io.superdurable.dex.Attribute;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;

import java.time.Duration;
import java.util.Map;

/**
 * The grading job of one sheet. Flow ID = the grading number, so markers look it up by that number.
 * Scoring takes one minute to one hour; the job reports to its marking session when it is done.
 */
public class SheetGradingFlow implements Flow<SheetGradingFlow.GradingRequest> {

    public static final String STATUS_SCORING = "SCORING";
    public static final String STATUS_GRADED = "GRADED";
    public static final String STATUS_FAILED = "FAILED";

    public record GradingRequest(String sessionNumber, String gradingNumber, String sheetId, String stationId,
                                 String scanUri) {
    }

    public record ScoreResult(int marks, int maxMarks) {
    }

    /** The scoring service. It must treat the grading number as an idempotency key. */
    public interface ScoringService {
        ScoreResult score(GradingRequest request);
    }

    /** Tells the marking session that a sheet is done. Must tolerate a repeated report. */
    public interface SessionNotifier {
        void sheetFinished(SheetFinished report);
    }

    public final Attribute<String> gradingStatus = Attribute.define("grading-status", String.class);
    public final Attribute<Long> marks = Attribute.define("marks", Long.class);
    public final Attribute<Long> maxMarks = Attribute.define("max-marks", Long.class);

    private final ScoringService scoring;
    private final SessionNotifier notifier;
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final MarkScoringFailed markScoringFailed = new MarkScoringFailed();
    private final ReportSheetFinished reportSheetFinished = new ReportSheetFinished();

    public SheetGradingFlow(ScoringService scoring, SessionNotifier notifier) {
        this.scoring = scoring;
        this.notifier = notifier;
    }

    @Override
    public StepList<GradingRequest> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(markScoringFailed, reportSheetFinished);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(gradingStatus, marks, maxMarks);
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Score the sheet with the scoring service and keep the marks."
    final class ScoreSheet implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            ScoreResult result = scoring.score(request);
            marks.set(context, (long) result.marks());
            maxMarks.set(context, (long) result.maxMarks());
            gradingStatus.set(context, STATUS_GRADED);
            return StepDecision.goTo(ReportSheetFinished.class,
                    new SheetFinished(request.sessionNumber(), request.gradingNumber(), true));
        }

        @Override
        public StepOptions getStepOptions() {
            // One silent call of up to an hour: the heartbeat timeout must cover it.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofHours(2))
                    .heartbeatTimeout(Duration.ofHours(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(30))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofMinutes(10))
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofHours(12))
                            .build())
                    .onExecuteFailureProceedTo(MarkScoringFailed.class)
                    .build();
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Record that scoring gave up on the sheet so the session can go on."
    final class MarkScoringFailed implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            gradingStatus.set(context, STATUS_FAILED);
            return StepDecision.goTo(ReportSheetFinished.class,
                    new SheetFinished(request.sessionNumber(), request.gradingNumber(), false));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Tell the marking session that this sheet is done."
    final class ReportSheetFinished implements Step<SheetFinished> {
        @Override
        public Class<SheetFinished> getInputType() {
            return SheetFinished.class;
        }

        @Override
        public StepDecision execute(Context context, SheetFinished report) {
            notifier.sheetFinished(report);
            return StepDecision.gracefulComplete(report);
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(1))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofMinutes(5))
                            .maximumAttempts(30)
                            .totalDuration(Duration.ofHours(24))
                            .build())
                    .build();
        }
    }

    // dex:field attribute-key:grading-status value-type:string editable:false description:"Grading status"
    // dex:field attribute-key:marks value-type:int64 editable:false description:"Marks given"
    // dex:field attribute-key:max-marks value-type:int64 editable:false description:"Marks available"
    @RPC(name = "GetDexSummary")
    public RPCResult<Map<String, Object>> getDexSummary(Context context) {
        return RPCResult.of(Map.of(
                "grading-status", orEmpty(gradingStatus.get(context)),
                "marks", orZero(marks.get(context)),
                "max-marks", orZero(maxMarks.get(context))));
    }

    // dex:field attribute-key:grading-status value-type:string editable:false description:"Grading status"
    // dex:field attribute-key:marks value-type:int64 editable:false description:"Marks given"
    // dex:field attribute-key:max-marks value-type:int64 editable:false description:"Marks available"
    @RPC(name = "GetDexDisplay")
    public RPCResult<Map<String, Object>> getDexDisplay(Context context) {
        return RPCResult.of(Map.of(
                "grading-status", orEmpty(gradingStatus.get(context)),
                "marks", orZero(marks.get(context)),
                "max-marks", orZero(maxMarks.get(context))));
    }

    private static long orZero(Long value) {
        return value == null ? 0L : value;
    }

    private static String orEmpty(String value) {
        return value == null ? "" : value;
    }
}
