package exam;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

import static exam.MarkingModel.Job;

final class ScoringService {
    static final Duration RESPONSE_WINDOW = Duration.ofHours(1);
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final URI scores;
    private final ObjectMapper json;

    ScoringService(String baseUrl, ObjectMapper json) {
        this.scores = URI.create(baseUrl.replaceAll("/+$", "") + "/scoring/scores");
        this.json = json;
    }

    record ScoreRequest(
            @JsonProperty("grading_number") String gradingNumber,
            @JsonProperty("sheet_id") String sheetId,
            @JsonProperty("candidate_number") String candidateNumber) {}

    record ScoreResponse(@JsonProperty("sheet_id") String sheetId, Integer score) {}

    record Result(Integer score, String error) {}

    Result score(Job job) throws IOException, InterruptedException {
        var input = new ScoreRequest(job.gradingNumber(), job.sheet().sheetId(), job.sheet().candidateNumber());
        var request = HttpRequest.newBuilder(scores)
                .timeout(RESPONSE_WINDOW.plusSeconds(15))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(input)))
                .build();
        var response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            return new Result(null, "Scoring service returned HTTP " + response.statusCode());
        }
        try {
            var result = json.readValue(response.body(), ScoreResponse.class);
            if (result != null && input.sheetId().equals(result.sheetId()) && result.score() != null) {
                return new Result(result.score(), null);
            }
        } catch (IOException malformed) {
            return new Result(null, "Scoring service returned invalid JSON");
        }
        return new Result(null, "Scoring service returned an invalid score");
    }
}
