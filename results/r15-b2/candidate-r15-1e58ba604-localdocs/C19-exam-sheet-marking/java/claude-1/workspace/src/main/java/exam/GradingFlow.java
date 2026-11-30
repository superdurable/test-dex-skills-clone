package exam;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import exam.Dtos.GradingRequest;
import io.superdurable.dex.*;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Grading of one answer sheet. Its Flow ID is the grading number, so markers can look it up
 * and regrade it by that number. It makes one scoring call, durably records the result.
 */
public class GradingFlow implements Flow<GradingRequest> {
    public static final String STATUS_SCORING = "SCORING";
    public static final String STATUS_GRADED = "GRADED";
    public static final String STATUS_FAILED = "FAILED";

    public final Attribute<String> status = Attribute.define("grading-status", String.class);
    public final Attribute<Double> score = Attribute.define("grading-score", Double.class);
    public final Attribute<String> sessionNumber = Attribute.define("grading-session", String.class);
    public final Attribute<String> sheetId = Attribute.define("grading-sheet-id", String.class);
    public final Attribute<String> candidateNumber = Attribute.define("grading-candidate", String.class);

    private final String scoringBaseUrl;
    private final HttpClient http = HttpClient.newHttpClient();
    private final ObjectMapper mapper = new ObjectMapper();
    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final RecordScoringFailure recordScoringFailure = new RecordScoringFailure();

    public GradingFlow(String scoringBaseUrl) {
        this.scoringBaseUrl = scoringBaseUrl.replaceAll("/+$", "");
    }

    @Override
    public StepList<GradingRequest> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(recordScoringFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, score, sessionNumber, sheetId, candidateNumber);
    }

    /** Initial attributes so the grading can be looked up the moment it starts. */
    public StartFlowOptions.Builder initialAttributes(StartFlowOptions.Builder b, GradingRequest r) {
        return b.addAttribute(status, STATUS_SCORING)
                .addAttribute(sessionNumber, r.sessionNumber())
                .addAttribute(sheetId, r.sheetId())
                .addAttribute(candidateNumber, r.candidateNumber());
    }

    // dex:group group-id:scoring group-label:"Scoring"
    // dex:explanation text:"Call the scoring service for the sheet and record its score."
    final class ScoreSheet implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(70))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(5))
                            .maximumInterval(Duration.ofMinutes(5))
                            .maximumAttempts(5)
                            .totalDuration(Duration.ofHours(8))
                            .build())
                    .onExecuteFailureProceedTo(RecordScoringFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            try {
                double result = callScoring(context, request);
                score.set(context, result);
                status.set(context, STATUS_GRADED);
                return StepDecision.gracefulComplete(result);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    // dex:group group-id:scoring group-label:"Scoring"
    // dex:explanation text:"Record that scoring failed for good after its retries ran out."
    final class RecordScoringFailure implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            status.set(context, STATUS_FAILED);
            return StepDecision.forceFail("scoring failed for sheet " + request.sheetId());
        }
    }

    /**
     * One scoring call (answers within an hour). The call is a pure scoring request, so a repeat
     * is harmless; grading_number is the Flow ID, stable across retries. Heartbeats while waiting.
     */
    private double callScoring(Context context, GradingRequest request) throws InterruptedException {
        try {
            String body = mapper.writeValueAsString(java.util.Map.of(
                    "grading_number", context.getFlowId(),
                    "sheet_id", request.sheetId(),
                    "candidate_number", request.candidateNumber()));
            HttpRequest req = HttpRequest.newBuilder(URI.create(scoringBaseUrl + "/scoring/scores"))
                    .timeout(Duration.ofMinutes(65))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build();
            CompletableFuture<HttpResponse<String>> future = http.sendAsync(req, HttpResponse.BodyHandlers.ofString());
            while (true) {
                if (context.isCancellationRequested()) {
                    future.cancel(true);
                    throw new InterruptedException("canceled");
                }
                try {
                    HttpResponse<String> response = future.get(20, TimeUnit.SECONDS);
                    if (response.statusCode() != 200) {
                        throw new IllegalStateException("scoring service answered " + response.statusCode() + ": " + response.body());
                    }
                    JsonNode node = mapper.readTree(response.body());
                    if (node == null || !node.hasNonNull("score") || !node.get("score").isNumber()) {
                        throw new IllegalStateException("scoring service returned no score: " + response.body());
                    }
                    return node.get("score").asDouble();
                } catch (TimeoutException stillWaiting) {
                    context.recordHeartbeat("waiting");
                }
            }
        } catch (InterruptedException e) {
            throw e;
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException("scoring call failed: " + e, e);
        }
    }
}
