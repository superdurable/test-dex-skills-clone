package com.exam.marking;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Calls the provided scoring service. */
public class ScoringClient {
    /** The service refused the request for good; retrying cannot help. */
    public static class PermanentScoringException extends RuntimeException {
        public PermanentScoringException(String m) { super(m); }
    }

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final String baseUrl;

    public ScoringClient(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** Scores a sheet. Calls {@code beat} about every 15 seconds while waiting. */
    public int score(String gradingNumber, String sheetId, String candidateNumber, Runnable beat) throws InterruptedException {
        try {
            String body = MAPPER.writeValueAsString(Map.of(
                    "grading_number", gradingNumber, "sheet_id", sheetId, "candidate_number", candidateNumber));
            HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/scoring/scores"))
                    .timeout(Duration.ofMinutes(70))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body)).build();
            CompletableFuture<HttpResponse<String>> f = http.sendAsync(req, HttpResponse.BodyHandlers.ofString());
            try {
                while (true) {
                    try {
                        HttpResponse<String> r = f.get(15, TimeUnit.SECONDS);
                        return parse(r);
                    } catch (TimeoutException t) {
                        beat.run();
                    }
                }
            } finally {
                f.cancel(true);
            }
        } catch (ExecutionException e) {
            throw new IllegalStateException("scoring call failed: " + e.getCause(), e.getCause());
        } catch (java.io.IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private static int parse(HttpResponse<String> r) throws java.io.IOException {
        int s = r.statusCode();
        if (s == 200) {
            JsonNode n = MAPPER.readTree(r.body());
            if (!n.hasNonNull("score")) throw new IllegalStateException("scoring response without score: " + r.body());
            return n.get("score").asInt();
        }
        if (s >= 400 && s < 500 && s != 408 && s != 429) {
            throw new PermanentScoringException("scoring service answered " + s + ": " + r.body());
        }
        throw new IllegalStateException("scoring service answered " + s);
    }
}
