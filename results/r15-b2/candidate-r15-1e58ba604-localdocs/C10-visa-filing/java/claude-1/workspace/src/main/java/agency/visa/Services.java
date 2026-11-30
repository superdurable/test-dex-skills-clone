package agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** HTTP client for the provided consulate portal and notification services. */
public class Services {
    /** The portal refused or failed a call. */
    public static class ServiceException extends RuntimeException {
        public ServiceException(String message) {
            super(message);
        }
    }

    private final String baseUrl;
    private final HttpClient http =
            HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper mapper = new ObjectMapper();

    public Services(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static Services fromEnvironment() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new Services(url);
    }

    /** Submits with a caller-chosen reference; repeats of one reference are one submission. */
    public String submitApplication(String reference, ApplicationRequest request) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("application_number", request.applicationNumber());
        body.put("traveler", request.traveler());
        body.put("documents", request.documents() == null ? List.of() : request.documents());
        return (String) call("POST", "/portal/applications", body).get("case_number");
    }

    public String checkStatus(String caseNumber) {
        return (String) call("GET", "/portal/cases/" + caseNumber + "/security-check", null).get("status");
    }

    public void withdraw(String caseNumber) {
        call("POST", "/portal/cases/" + caseNumber + "/withdrawal", Map.of());
    }

    public void notifyStaff(String applicationNumber, String message) {
        call("POST", "/notifications/staff",
                Map.of("application_number", applicationNumber, "message", message));
    }

    public void notifyTraveler(String applicationNumber, String traveler, String message) {
        call("POST", "/notifications/travelers",
                Map.of("application_number", applicationNumber, "traveler", traveler, "message", message));
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> call(String method, String path, Object body) {
        try {
            HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(Duration.ofSeconds(20))
                    .header("Content-Type", "application/json");
            if (body == null) {
                builder.GET();
            } else {
                builder.method(method, HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)));
            }
            HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() / 100 != 2) {
                throw new ServiceException(method + " " + path + " -> " + response.statusCode() + " " + response.body());
            }
            return mapper.readValue(response.body(), Map.class);
        } catch (IOException e) {
            throw new ServiceException(method + " " + path + " failed: " + e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ServiceException(method + " " + path + " interrupted");
        }
    }
}
