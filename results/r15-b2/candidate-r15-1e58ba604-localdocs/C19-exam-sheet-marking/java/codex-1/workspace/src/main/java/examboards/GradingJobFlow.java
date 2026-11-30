package examboards;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.*;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Objects;

import examboards.Marking.Job;

public class GradingJobFlow implements Flow<Void> {
    static final Duration MAX_SCORING_DURATION = Duration.ofHours(1);

    public final Attribute<Job> job = Attribute.define("job", Job.class);
    public final Attribute<Result> result = Attribute.define("result", Result.class);
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final HttpClient http;
    private final ObjectMapper json;
    private final URI scoringUrl;

    public GradingJobFlow(HttpClient http, ObjectMapper json, String baseUrl) {
        this.http = http;
        this.json = json;
        this.scoringUrl = URI.create(baseUrl.replaceAll("/+$", "") + "/scoring/scores");
    }

    public record Result(Integer score, String error) {}

    private record ScoreRequest(@JsonProperty("grading_number") String gradingNumber,
                                @JsonProperty("sheet_id") String sheetId,
                                @JsonProperty("candidate_number") String candidateNumber) {}

    private record ScoreResponse(@JsonProperty("sheet_id") String sheetId, Integer score) {}

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(job, result);
    }

    @Override
    public StepList<Void> getSteps() {
        return StepList.startStep(scoreSheet);
    }

    // dex:group group-id:grade group-label:"Grade"
    // dex:explanation text:"Send the scanned sheet to the scoring service and store its reply."
    final class ScoreSheet implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            Duration budget = MAX_SCORING_DURATION.plusMinutes(2);
            return StepOptions.newBuilder()
                    .executeMethodTimeout(budget)
                    .heartbeatTimeout(budget)
                    .executeDurability(StepDurability.SYNC)
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(1).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Void ignored) {
            if (context.isCancellationRequested()) {
                return StepDecision.deadEnd();
            }
            Result reply = score(job.get(context));
            result.set(context, reply);
            if (reply.error() != null) {
                return StepDecision.forceFail(reply.error());
            }
            return StepDecision.forceComplete(reply);
        }
    }

    private Result score(Job input) {
        try {
            ScoreRequest body = new ScoreRequest(input.gradingNumber(), input.sheet().sheetId(),
                    input.sheet().candidateNumber());
            HttpRequest request = HttpRequest.newBuilder(scoringUrl)
                    .timeout(MAX_SCORING_DURATION.plusSeconds(30))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)))
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                return new Result(null, "Scoring service returned HTTP " + response.statusCode());
            }
            try {
                ScoreResponse score = json.readValue(response.body(), ScoreResponse.class);
                if (score != null && Objects.equals(body.sheetId(), score.sheetId()) && score.score() != null) {
                    return new Result(score.score(), null);
                }
            } catch (IOException malformed) {
                return new Result(null, "Invalid scoring response");
            }
            return new Result(null, "Invalid scoring response");
        } catch (IOException failure) {
            throw new UncheckedIOException("Scoring call did not return a complete reply", failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Scoring call interrupted", interrupted);
        }
    }
}
