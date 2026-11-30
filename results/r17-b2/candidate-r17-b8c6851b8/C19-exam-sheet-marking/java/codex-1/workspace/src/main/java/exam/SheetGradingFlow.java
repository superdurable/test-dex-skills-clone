package exam;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.io.IOException;
import java.time.Duration;

import exam.Marking.GradingView;
import exam.Marking.Work;

public final class SheetGradingFlow implements Flow<Void> {
    public final Attribute<GradingView> grading = Attribute.define("grading", GradingView.class);
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final ResolveUncertainScore resolveUncertainScore = new ResolveUncertainScore();
    private final ScoringService scoring;

    SheetGradingFlow(ScoringService scoring) {
        this.scoring = scoring;
    }

    static GradingView initialView(Work work) {
        return new GradingView(work.sessionNumber(), work.gradingNumber(), work.sheet(), "GRADING", null, null);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(grading);
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(resolveUncertainScore);
    }

    // dex:group group-id:scoring group-label:"Score sheet"
    // dex:explanation text:"Call the scoring service and store the grading outcome."
    final class ScoreSheet implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            Duration timeout = ScoringService.CALL_LIMIT.plusMinutes(5);
            return StepOptions.newBuilder()
                    .executeMethodTimeout(timeout)
                    .heartbeatTimeout(timeout)
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(1).build())
                    .onExecuteFailureProceedTo(ResolveUncertainScore.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            GradingView work = grading.get(context);
            ScoringService.Result result;
            try {
                result = scoring.score(work);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Scoring call was interrupted", interrupted);
            } catch (IOException uncertain) {
                throw new IllegalStateException("Scoring call outcome is unknown", uncertain);
            }
            String status = result.error() == null ? "GRADED" : "FAILED";
            GradingView view = new GradingView(work.sessionNumber(), work.gradingNumber(),
                    work.sheet(), status, result.score(), result.error());
            grading.set(context, view);
            return StepDecision.forceComplete(view);
        }
    }

    // dex:group group-id:scoring group-label:"Score sheet"
    // dex:explanation text:"Keep the slot reserved until an uncertain scoring call can no longer be running."
    final class ResolveUncertainScore implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(ScoringService.CALL_LIMIT));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            GradingView work = grading.get(context);
            GradingView view = new GradingView(work.sessionNumber(), work.gradingNumber(),
                    work.sheet(), "FAILED", null, "Scoring outcome was unknown");
            grading.set(context, view);
            return StepDecision.forceComplete(view);
        }
    }
}
