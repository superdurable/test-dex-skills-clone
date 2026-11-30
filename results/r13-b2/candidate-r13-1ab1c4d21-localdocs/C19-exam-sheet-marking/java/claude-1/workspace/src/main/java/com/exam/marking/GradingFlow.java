package com.exam.marking;

import com.exam.marking.Dtos.GradingRecord;
import com.exam.marking.Dtos.GradingRequest;
import io.superdurable.dex.*;
import java.time.Duration;

/**
 * Grading of one answer sheet. Flow ID = grading number, so markers look it up and regrade by it.
 */
public class GradingFlow implements Flow<GradingRequest> {
    public final Attribute<GradingRecord> record = Attribute.define("grading-record", GradingRecord.class);

    private final ScoringClient scoring;
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final RecordScoringFailure recordFailure = new RecordScoringFailure();

    public GradingFlow(ScoringClient scoring) {
        this.scoring = scoring;
    }

    @Override
    public StepList<GradingRequest> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(recordFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(record);
    }

    public static GradingRecord scoringRecord(GradingRequest r) {
        return new GradingRecord(r.gradingNumber(), r.sessionNumber(), r.sheetId(), r.candidateNumber(), "SCORING", null);
    }

    private static GradingRecord with(GradingRequest r, String status, Integer score) {
        return new GradingRecord(r.gradingNumber(), r.sessionNumber(), r.sheetId(), r.candidateNumber(), status, score);
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Ask the scoring service for the sheet's score."
    final class ScoreSheet implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(80))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(4).totalDuration(Duration.ofHours(5)).build())
                    .onExecuteFailureProceedTo(RecordScoringFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingRequest req) {
            int score;
            try {
                // The grading number is the stable key of this effect across retries.
                score = scoring.score(req.gradingNumber(), req.sheetId(), req.candidateNumber(),
                        () -> context.recordHeartbeat(1));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            } catch (ScoringClient.PermanentScoringException e) {
                record.set(context, with(req, "FAILED", null));
                return StepDecision.forceFail(e.getMessage());
            }
            record.set(context, with(req, "GRADED", score));
            return StepDecision.gracefulComplete(score);
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Mark the sheet as not graded after scoring kept failing."
    final class RecordScoringFailure implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepDecision execute(Context context, GradingRequest req) {
            record.set(context, with(req, "FAILED", null));
            return StepDecision.forceFail("scoring failed for " + req.gradingNumber());
        }
    }
}
