package agency.visa;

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
import java.util.Set;

final class ConsulateServices {
    private static final Set<String> CHECK_STATUSES = Set.of("received", "in review", "approved", "refused");
    private final URI base;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    ConsulateServices(URI base, ObjectMapper json) {
        if (!Set.of("http", "https").contains(base.getScheme()) || base.getHost() == null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
        }
        this.base = base;
        this.json = json;
    }

    String submit(VisaFlow.Application application, String reference) {
        return requiredText(request("POST", "/portal/applications", Map.of(
                "reference", reference,
                "application_number", application.applicationNumber(),
                "traveler", application.traveler(),
                "documents", application.documents())), "case_number");
    }

    String check(String caseNumber) {
        String status = requiredText(request("GET", casePath(caseNumber) + "/security-check", null), "status");
        if (!CHECK_STATUSES.contains(status)) {
            throw new IllegalStateException("Unrecognized security check status");
        }
        return status;
    }

    void withdraw(String caseNumber) {
        JsonNode result = request("POST", casePath(caseNumber) + "/withdrawal", Map.of());
        if (!"withdrawn".equals(requiredText(result, "status"))) {
            throw new IllegalStateException("Portal did not confirm withdrawal");
        }
    }

    void notifyStaff(String number, String message) {
        requiredText(request("POST", "/notifications/staff",
                Map.of("application_number", number, "message", message)), "notification_id");
    }

    void notifyTraveler(VisaFlow.Identity identity) {
        requiredText(request("POST", "/notifications/travelers", Map.of(
                "application_number", identity.applicationNumber(),
                "traveler", identity.traveler(),
                "message", "Your visa application expired after 14 days.")), "notification_id");
    }

    private static String casePath(String caseNumber) {
        return "/portal/cases/" + URLEncoder.encode(caseNumber, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private JsonNode request(String method, String path, Map<String, ?> body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(base.resolve(path))
                    .timeout(Duration.ofSeconds(8)).header("Accept", "application/json");
            if (body == null) {
                request.GET();
            } else {
                request.header("Content-Type", "application/json")
                        .method(method, HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)));
            }
            HttpResponse<byte[]> response = http.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
            if (response.statusCode() != 200) {
                throw new IllegalStateException("Consulate service returned HTTP " + response.statusCode()
                        + " for " + method);
            }
            return json.readTree(response.body());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Service request interrupted", interrupted);
        } catch (IOException failure) {
            throw new IllegalStateException("Service request failed", failure);
        }
    }

    private static String requiredText(JsonNode response, String field) {
        JsonNode value = response == null ? null : response.get(field);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalStateException("Service response omitted " + field);
        }
        return value.textValue();
    }
}
