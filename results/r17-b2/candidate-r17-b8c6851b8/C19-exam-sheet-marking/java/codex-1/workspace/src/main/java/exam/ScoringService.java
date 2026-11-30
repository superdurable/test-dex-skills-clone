package exam;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

final class ScoringService {
    static final Duration CALL_LIMIT = Duration.ofHours(1);

    private final ObjectMapper json;
    private final URI endpoint;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    ScoringService(String baseUrl, ObjectMapper json) {
        this.json = json;
        endpoint = URI.create(baseUrl.replaceFirst("/+$", "") + "/scoring/scores");
    }

    Result score(Marking.GradingView work) throws IOException, InterruptedException {
        String body = json.writeValueAsString(Map.of(
                "grading_number", work.gradingNumber(),
                "sheet_id", work.sheet().sheetId(),
                "candidate_number", work.sheet().candidateNumber()));
        HttpRequest request = HttpRequest.newBuilder(endpoint)
                .timeout(CALL_LIMIT.plusSeconds(5))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            return new Result(null, "Scoring service returned HTTP " + response.statusCode());
        }
        try {
            JsonNode result = json.readTree(response.body());
            if (result != null && work.sheet().sheetId().equals(result.path("sheet_id").asText())
                    && result.path("score").isNumber()) {
                return new Result(result.get("score").decimalValue(), null);
            }
        } catch (IOException malformedResponse) {
            return new Result(null, "Scoring service returned invalid JSON");
        }
        return new Result(null, "Scoring response did not contain a valid score for this sheet");
    }

    record Result(BigDecimal score, String error) {}
}
