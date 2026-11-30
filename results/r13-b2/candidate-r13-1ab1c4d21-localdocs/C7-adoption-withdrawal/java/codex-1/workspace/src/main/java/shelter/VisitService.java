package shelter;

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

final class VisitService {
    enum Status { SCHEDULED, PASS, FAIL, CANCELLED }

    private final String baseUrl;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(4)).build();

    VisitService(String baseUrl, ObjectMapper json) {
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.json = json;
    }

    Status book(HomeVisitFlow.Visit visit, String reference) {
        Map<String, String> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", visit.visitNumber());
        if (visit.applicationNumber() != null) body.put("application_number", visit.applicationNumber());
        if (visit.applicant() != null) body.put("applicant", visit.applicant());
        if (visit.animal() != null) body.put("animal", visit.animal());
        return request("/visits/home-visits", body);
    }

    Status status(String number) {
        return request(path(number), null);
    }

    Status cancel(String number) {
        return request(path(number) + "/cancellation", Map.of());
    }

    private String path(String number) {
        return "/visits/home-visits/" + URLEncoder.encode(number, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private Status request(String path, Map<String, String> body) {
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(Duration.ofSeconds(8)).header("Accept", "application/json");
            if (body != null) {
                request.header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
            }
            HttpResponse<String> response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IllegalStateException("Visit service returned HTTP " + response.statusCode());
            }
            return switch (json.readTree(response.body()).path("status").asText()) {
                case "scheduled" -> Status.SCHEDULED;
                case "pass" -> Status.PASS;
                case "fail" -> Status.FAIL;
                case "cancelled" -> Status.CANCELLED;
                default -> throw new IllegalStateException("Unexpected visit service status");
            };
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Visit service call interrupted", interrupted);
        } catch (IOException failure) {
            throw new IllegalStateException("Visit service call failed", failure);
        }
    }
}
