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

/** HTTP client for the provided visit service (base URL from DEX_TEST_SERVICES_URL). */
public final class VisitServiceClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String base;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public VisitServiceClient(String baseUrl) {
        this.base = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static VisitServiceClient fromEnvironment() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new VisitServiceClient(url);
    }

    /** Books (or joins) the visit; the reference makes a repeated booking a no-op. Returns its status. */
    public String book(String reference, Dtos.VisitRequest visit) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", visit.visitNumber());
        if (visit.applicationNumber() != null) body.put("application_number", visit.applicationNumber());
        if (visit.applicant() != null) body.put("applicant", visit.applicant());
        if (visit.animal() != null) body.put("animal", visit.animal());
        return status(send("POST", "/visits/home-visits", body));
    }

    /** Returns scheduled, pass, fail or cancelled. */
    public String status(String visitNumber) {
        return status(send("GET", "/visits/home-visits/" + enc(visitNumber), null));
    }

    /** Cancels a scheduled visit (idempotent); returns the resulting status. */
    public String cancel(String visitNumber) {
        return status(send("POST", "/visits/home-visits/" + enc(visitNumber) + "/cancellation", Map.of()));
    }

    private static String status(JsonNode node) {
        return node.path("status").asText();
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private JsonNode send(String method, String path, Object body) {
        try {
            HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/json");
            if (body == null) {
                b.GET();
            } else {
                b.method(method, HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)));
            }
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2) {
                // Transient or unexpected: surface so the Step retries.
                throw new IllegalStateException("visit service " + method + " " + path + " -> " + r.statusCode() + " " + r.body());
            }
            return JSON.readTree(r.body());
        } catch (IOException e) {
            throw new IllegalStateException("visit service call failed: " + e, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        }
    }
}
