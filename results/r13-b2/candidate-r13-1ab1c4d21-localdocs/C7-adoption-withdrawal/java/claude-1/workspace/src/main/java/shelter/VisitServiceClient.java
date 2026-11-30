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

/** Thin HTTP client of the provided home visit service (SERVICES.md). Any non-200 answer throws, so the Step retries. */
public final class VisitServiceClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final String base;

    public VisitServiceClient(String baseUrl) {
        this.base = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public String book(String reference, VisitRequestView v) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", v.visitNumber());
        if (v.applicationNumber() != null) body.put("application_number", v.applicationNumber());
        if (v.applicant() != null) body.put("applicant", v.applicant());
        if (v.animal() != null) body.put("animal", v.animal());
        return status(send(HttpRequest.newBuilder(URI.create(base + "/visits/home-visits"))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))));
    }

    public String status(String visitNumber) throws IOException {
        return status(send(HttpRequest.newBuilder(URI.create(base + "/visits/home-visits/" + enc(visitNumber))).GET()));
    }

    public String cancel(String visitNumber) throws IOException {
        return status(send(HttpRequest.newBuilder(
                        URI.create(base + "/visits/home-visits/" + enc(visitNumber) + "/cancellation"))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{}"))));
    }

    /** What the booking call needs from a visit request. */
    public interface VisitRequestView {
        String visitNumber();
        String applicationNumber();
        String applicant();
        String animal();
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private JsonNode send(HttpRequest.Builder b) throws IOException {
        try {
            HttpResponse<String> r = http.send(b.timeout(Duration.ofSeconds(10)).build(),
                    HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() != 200) {
                throw new IOException("visit service answered " + r.statusCode() + ": " + r.body());
            }
            return JSON.readTree(r.body());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("interrupted", e);
        }
    }

    private static String status(JsonNode n) throws IOException {
        JsonNode s = n.get("status");
        if (s == null || !s.isTextual()) throw new IOException("visit service answer has no status: " + n);
        return s.asText();
    }
}
