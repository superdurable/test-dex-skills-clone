package exam;

import io.superdurable.dex.*;
import exam.Models.GradingInput;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Grades one scanned sheet by calling the scoring service. Flow ID = grading number. */
public class GradingFlow implements Flow<GradingInput> {
    public final Attribute<GradingInput> gradingInput = Attribute.define("grading-input", GradingInput.class);
    public final Attribute<Integer> score = Attribute.define("grading-score", Integer.class);
    public final Attribute<String> gradingStatus = Attribute.define("grading-status", String.class);

    private static final ObjectMapper JSON = new ObjectMapper();
    private final String scoringBaseUrl;
    private final HttpClient http = HttpClient.newHttpClient();
    private final ScoreSheet scoreSheet = new ScoreSheet();

    public GradingFlow(String scoringBaseUrl) {
        this.scoringBaseUrl = scoringBaseUrl.replaceAll("/+$", "");
    }

    @Override
    public StepList<GradingInput> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps();
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(gradingInput, score, gradingStatus);
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Call the scoring service for the sheet and record its score."
    final class ScoreSheet implements Step<GradingInput> {
        @Override
        public Class<GradingInput> getInputType() {
            return GradingInput.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // One scoring call answers within an hour; heartbeats keep the attempt alive meanwhile.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(90))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofHours(6))
                            .build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingInput input) {
            gradingStatus.set(context, "GRADING");
            Map<String, String> body = Map.of(
                    "grading_number", input.gradingNumber(),
                    "sheet_id", input.sheetId(),
                    "candidate_number", input.candidateNumber());
            CompletableFuture<HttpResponse<String>> call;
            try {
                HttpRequest request = HttpRequest.newBuilder(URI.create(scoringBaseUrl + "/scoring/scores"))
                        .timeout(Duration.ofMinutes(65))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                        .build();
                call = http.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            } catch (Exception e) {
                throw new IllegalStateException(e);
            }
            try {
                while (true) {
                    if (context.isCancellationRequested()) {
                        call.cancel(true);
                        return StepDecision.deadEnd();
                    }
                    try {
                        HttpResponse<String> response = call.get(20, TimeUnit.SECONDS);
                        return handle(context, input, response);
                    } catch (TimeoutException stillWaiting) {
                        context.recordHeartbeat(1);
                    }
                }
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                call.cancel(true);
                return StepDecision.deadEnd();
            } catch (java.util.concurrent.ExecutionException failed) {
                throw new IllegalStateException("scoring call failed", failed.getCause());
            }
        }

        private StepDecision handle(Context context, GradingInput input, HttpResponse<String> response) {
            int status = response.statusCode();
            if (status == 200) {
                try {
                    JsonNode node = JSON.readTree(response.body());
                    if (node.hasNonNull("score")) {
                        int value = node.get("score").asInt();
                        score.set(context, value);
                        gradingStatus.set(context, "GRADED");
                        return StepDecision.forceComplete(value);
                    }
                } catch (Exception e) {
                    throw new IllegalStateException("unreadable scoring response", e);
                }
                throw new IllegalStateException("scoring response without score");
            }
            if (status >= 400 && status < 500 && status != 408 && status != 429) {
                gradingStatus.set(context, "REJECTED");
                return StepDecision.forceFail("scoring service rejected the sheet: " + status + " " + response.body());
            }
            throw new IllegalStateException("scoring service answered " + status);
        }
    }
}
