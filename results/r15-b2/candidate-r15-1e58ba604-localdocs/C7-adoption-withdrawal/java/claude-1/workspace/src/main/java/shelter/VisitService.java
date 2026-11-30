package shelter;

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

/** HTTP client for the provided home visit service (base URL from DEX_TEST_SERVICES_URL). */
public final class VisitService {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public VisitService(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static VisitService fromEnvironment() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new VisitService(url);
    }

    /** Books (or joins) the visit. The reference makes a repeated booking a no-op. Returns the status. */
    public String book(String reference, String visitNumber, String applicationNumber, String applicant, String animal) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", visitNumber);
        if (applicationNumber != null) body.put("application_number", applicationNumber);
        if (applicant != null) body.put("applicant", applicant);
        if (animal != null) body.put("animal", animal);
        try {
            return send(HttpRequest.newBuilder(URI.create(baseUrl + "/visits/home-visits"))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body))));
        } catch (IOException e) {
            throw new IllegalStateException("book failed: " + e.getMessage(), e);
        }
    }

    /** Status of the visit number's latest booking: scheduled, pass, fail or cancelled. */
    public String status(String visitNumber) {
        return send(HttpRequest.newBuilder(URI.create(baseUrl + "/visits/home-visits/" + enc(visitNumber))).GET());
    }

    /** Cancels a scheduled visit (or a booking still to arrive). Idempotent; a finished visit keeps its status. */
    public String cancel(String visitNumber) {
        return send(HttpRequest.newBuilder(URI.create(baseUrl + "/visits/home-visits/" + enc(visitNumber) + "/cancellation"))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{}")));
    }

    private String send(HttpRequest.Builder request) {
        try {
            HttpResponse<String> response = http.send(request.timeout(Duration.ofSeconds(15)).build(),
                    HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IllegalStateException("visit service answered " + response.statusCode() + ": " + response.body());
            }
            JsonNode node = JSON.readTree(response.body());
            return node.path("status").asText();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        } catch (IOException e) {
            throw new IllegalStateException("visit service call failed: " + e.getMessage(), e);
        }
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20");
    }
}
