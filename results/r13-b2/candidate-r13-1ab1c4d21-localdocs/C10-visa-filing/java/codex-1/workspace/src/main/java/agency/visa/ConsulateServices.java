package agency.visa;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;

final class ConsulateServices {
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(8);

    private final String baseUrl;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build();

    ConsulateServices(URI baseUrl, ObjectMapper json) {
        if (!("http".equals(baseUrl.getScheme()) || "https".equals(baseUrl.getScheme()))
                || baseUrl.getHost() == null || baseUrl.getQuery() != null || baseUrl.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.baseUrl = baseUrl.toString().replaceAll("/+$", "");
        this.json = json;
    }

    String submit(VisaApplicationFlow.Application application) throws IOException {
        JsonNode response = call("/portal/applications", Map.of(
                "reference", application.applicationNumber(),
                "application_number", application.applicationNumber(),
                "traveler", application.traveler(),
                "documents", application.documents()), null);
        return requiredText(response, "case_number");
    }

    VisaApplicationFlow.CheckStatus check(String caseNumber) throws IOException {
        String status = requiredText(call(casePath(caseNumber) + "/security-check", null, null), "status");
        return switch (status) {
            case "received" -> VisaApplicationFlow.CheckStatus.RECEIVED;
            case "in review" -> VisaApplicationFlow.CheckStatus.IN_REVIEW;
            case "approved" -> VisaApplicationFlow.CheckStatus.APPROVED;
            case "refused" -> VisaApplicationFlow.CheckStatus.REFUSED;
            default -> throw new IOException("Unrecognized security check status");
        };
    }

    void withdraw(String caseNumber, String effectKey) throws IOException {
        call(casePath(caseNumber) + "/withdrawal", Map.of(), effectKey);
    }

    void notifyStaff(VisaApplicationFlow.Applicant applicant, String message, String effectKey) throws IOException {
        call("/notifications/staff", Map.of(
                "application_number", applicant.applicationNumber(),
                "message", message), effectKey);
    }

    void notifyTraveler(VisaApplicationFlow.Applicant applicant, String message, String effectKey) throws IOException {
        call("/notifications/travelers", Map.of(
                "application_number", applicant.applicationNumber(),
                "traveler", applicant.traveler(),
                "message", message), effectKey);
    }

    private JsonNode call(String path, Map<String, ?> body, String effectKey) throws IOException {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(REQUEST_TIMEOUT)
                .header("Accept", "application/json");
        if (body != null) {
            request.header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)));
        }
        if (effectKey != null) {
            request.header("Idempotency-Key", effectKey);
        }

        HttpResponse<byte[]> response;
        try {
            response = http.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException("Service request interrupted");
        }
        if (response.statusCode() != 200) {
            throw new IOException("Service returned HTTP " + response.statusCode() + " for " + path);
        }
        return json.readTree(response.body());
    }

    private static String requiredText(JsonNode body, String property) throws IOException {
        if (body == null || !body.path(property).isTextual() || body.path(property).textValue().isBlank()) {
            throw new IOException("Service response lacks " + property);
        }
        return body.path(property).textValue();
    }

    private static String casePath(String caseNumber) {
        return "/portal/cases/" + URLEncoder.encode(caseNumber, StandardCharsets.UTF_8).replace("+", "%20");
    }
}
