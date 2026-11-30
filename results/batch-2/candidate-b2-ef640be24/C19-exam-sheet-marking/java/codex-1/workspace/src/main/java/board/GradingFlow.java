package board;

import io.superdurable.dex.*;
import java.time.Duration;

/** One independently addressable scoring job. */
public class GradingFlow implements Flow<GradingFlow.Request> {
    public record Request(String gradingNumber, String sheetNumber) {}
    public record Result(String gradingNumber, String sheetNumber, int score) {}

    public final Attribute<Result> result = Attribute.define("result", Result.class);
    private final ScoreSheet scoreSheet = new ScoreSheet();

    @Override public StepList<Request> getSteps() { return StepList.startStep(scoreSheet); }
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(result); }

    // dex:group group-id:scoring group-label:"Scoring"
    // dex:explanation text:"Score the sheet with a fixed stand-in for the scoring service."
    public final class ScoreSheet implements Step<Request> {
        @Override public Class<Request> getInputType() { return Request.class; }
        @Override public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(2)).build();
        }
        @Override public StepDecision execute(Context context, Request request) {
            Result scored = new Result(request.gradingNumber(), request.sheetNumber(), score(request));
            result.set(context, scored);
            return StepDecision.gracefulComplete(scored);
        }
    }

    private static int score(Request request) { return 80; }
}
