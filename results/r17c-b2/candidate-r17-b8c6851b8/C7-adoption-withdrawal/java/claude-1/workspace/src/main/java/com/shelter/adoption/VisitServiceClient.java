package com.shelter.adoption;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/** HTTP client for the provided home visit service (see SERVICES.md). Every method is safe to repeat. */
public final class VisitServiceClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public VisitServiceClient(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static VisitServiceClient fromEnvironment() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new VisitServiceClient(url);
    }

    /** Books a visit; the same reference books it once. Returns the visit status (lower case). */
    public String book(String reference, String visitNumber, String applicationNumber, String applicant, String animal)
            throws IOException, InterruptedException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", visitNumber);
        if (applicationNumber != null) body.put("application_number", applicationNumber);
        if (applicant != null) body.put("applicant", applicant);
        if (animal != null) body.put("animal", animal);
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + "/visits/home-visits"))
                .timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                .build();
        return statusOf(http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)));
    }

    public String status(String visitNumber) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + "/visits/home-visits/" + enc(visitNumber)))
                .timeout(Duration.ofSeconds(15)).GET().build();
        return statusOf(http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)));
    }

    /** Cancels a scheduled visit (or a booking still to arrive). A finished visit keeps its status. */
    public String cancel(String visitNumber) throws IOException, InterruptedException {
        HttpRequest request = HttpRequest.newBuilder(
                        URI.create(baseUrl + "/visits/home-visits/" + enc(visitNumber) + "/cancellation"))
                .timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{}"))
                .build();
        return statusOf(http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8)));
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private static String statusOf(HttpResponse<String> response) throws IOException {
        if (response.statusCode() != 200) {
            throw new IOException("visit service answered " + response.statusCode() + ": " + response.body());
        }
        JsonNode node = JSON.readTree(response.body());
        JsonNode status = node.get("status");
        if (status == null || !status.isTextual()) {
            throw new IOException("visit service answer has no status: " + response.body());
        }
        return status.asText().toLowerCase();
    }
}
