package exam;

import io.superdurable.dex.*;

import java.io.IOException;
import java.time.Duration;

import static exam.MarkingModel.Job;

public final class GradingJob implements Flow<Job> {
    final Attribute<Job> job = Attribute.define("job", Job.class);
    final Attribute<Outcome> outcome = Attribute.define("outcome", Outcome.class);
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final ResolveUncertainScore resolveUncertainScore = new ResolveUncertainScore();
    private final ScoringService scoring;

    GradingJob(ScoringService scoring) {
        this.scoring = scoring;
    }

    public record Outcome(Integer score, String error) {}

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(job, outcome);
    }

    @Override
    public StepList<Job> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(resolveUncertainScore);
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Send the scanned sheet to the scoring service and record its score."
    final class ScoreSheet implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeDurability(StepDurability.SYNC)
                    .executeMethodTimeout(Duration.ofMinutes(61))
                    .heartbeatTimeout(Duration.ofMinutes(61))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(1).build())
                    .onExecuteFailureProceedTo(ResolveUncertainScore.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Job input) {
            if (context.isCancellationRequested()) {
                throw new IllegalStateException("Grading attempt canceled");
            }
            ScoringService.Result response;
            try {
                response = scoring.score(input);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Scoring interrupted", interrupted);
            } catch (IOException uncertain) {
                throw new IllegalStateException("Scoring call did not return a response", uncertain);
            }
            outcome.set(context, new Outcome(response.score(), response.error()));
            if (response.error() != null) {
                return StepDecision.forceFail(response.error());
            }
            return StepDecision.gracefulComplete(response.score());
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Keep the slot reserved until an uncertain scoring request has had time to finish."
    final class ResolveUncertainScore implements Step<Job> {
        @Override
        public Class<Job> getInputType() {
            return Job.class;
        }

        @Override
        public Wait waitFor(Context context, Job input) {
            return Wait.until(Timer.byDuration(Duration.ofMinutes(62)));
        }

        @Override
        public StepDecision execute(Context context, Job input) {
            var error = "Scoring outcome is unknown. Submit a regrade to try again.";
            outcome.set(context, new Outcome(null, error));
            return StepDecision.forceFail(error);
        }
    }
}
