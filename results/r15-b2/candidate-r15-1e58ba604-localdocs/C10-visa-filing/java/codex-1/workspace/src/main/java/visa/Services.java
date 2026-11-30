package visa;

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
import java.util.Map;
import java.util.concurrent.CancellationException;

final class Services {
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final ObjectMapper json = new ObjectMapper();

    Services(String baseUrl) {
        URI uri = URI.create(baseUrl);
        if (uri.getHost() == null || !("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.baseUrl = baseUrl.replaceAll("/+$", "");
    }

    // The portal's documented 422 guarantees that nothing was submitted.
    String submit(VisaApplicationFlow.Application app, String reference) throws IOException {
        var response = send("/portal/applications", Map.of(
                "reference", reference,
                "application_number", app.applicationNumber(),
                "traveler", app.traveler(),
                "documents", app.documents()), reference);
        return response.statusCode() == 422 ? null : field(response, "case_number");
    }

    String check(String caseNumber) throws IOException {
        String status = field(send(casePath(caseNumber) + "/security-check", null, null), "status");
        return switch (status) {
            case "received", "in review", "approved", "refused" -> status;
            default -> throw new IOException("Unknown security check status");
        };
    }

    void withdraw(String caseNumber, String reference) throws IOException {
        var response = send(casePath(caseNumber) + "/withdrawal", Map.of(), reference + "-withdrawal");
        if (!"withdrawn".equals(field(response, "status"))) {
            throw new IOException("Portal did not confirm withdrawal");
        }
    }

    void notifyStaff(VisaApplicationFlow.Application app, String message, String key)
            throws IOException {
        field(send("/notifications/staff", Map.of(
                "application_number", app.applicationNumber(), "message", message), key), "notification_id");
    }

    void notifyTraveler(VisaApplicationFlow.Application app, String message, String key)
            throws IOException {
        field(send("/notifications/travelers", Map.of(
                "application_number", app.applicationNumber(), "traveler", app.traveler(),
                "message", message), key), "notification_id");
    }

    private HttpResponse<String> send(String path, Map<String, ?> body, String key)
            throws IOException {
        var request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(Duration.ofSeconds(5))
                .header("Accept", "application/json");
        if (body != null) {
            request.header("Content-Type", "application/json")
                    .header("Idempotency-Key", key)
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        }
        try {
            return http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new CancellationException("Provider request interrupted");
        }
    }

    private String field(HttpResponse<String> response, String name) throws IOException {
        if (response.statusCode() != 200) {
            throw new IOException("Provider returned HTTP " + response.statusCode());
        }
        JsonNode body = json.readTree(response.body());
        JsonNode value = body == null ? null : body.get(name);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IOException("Missing provider response field " + name);
        }
        return value.textValue();
    }

    private static String casePath(String caseNumber) {
        return "/portal/cases/" + URLEncoder.encode(caseNumber, StandardCharsets.UTF_8).replace("+", "%20");
    }
}
