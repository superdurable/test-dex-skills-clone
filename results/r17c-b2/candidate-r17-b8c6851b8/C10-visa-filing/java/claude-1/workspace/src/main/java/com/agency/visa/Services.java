package com.agency.visa;

import com.fasterxml.jackson.databind.JsonNode;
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
    /** The portal refused a submission (HTTP 422). Nothing was submitted. */
    public static final class PortalRefusedException extends RuntimeException {
        public PortalRefusedException(String message) {
            super(message);
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public Services(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static Services fromEnv() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new Services(url);
    }

    /** Idempotent by reference: repeats return the same case number. */
    public String submitApplication(String reference, String applicationNumber, String traveler, List<String> documents) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("application_number", applicationNumber);
        body.put("traveler", traveler);
        if (documents != null) {
            body.put("documents", documents);
        }
        HttpResponse<String> r = send("POST", "/portal/applications", body);
        if (r.statusCode() == 422) {
            throw new PortalRefusedException(r.body());
        }
        return field(r, "case_number");
    }

    /** Returns one of: received, in review, approved, refused. */
    public String securityCheckStatus(String caseNumber) {
        HttpResponse<String> r = send("GET", "/portal/cases/" + caseNumber + "/security-check", null);
        return field(r, "status");
    }

    /** Withdrawing twice is harmless: the same case ends up withdrawn. */
    public void withdrawCase(String caseNumber) {
        field(send("POST", "/portal/cases/" + caseNumber + "/withdrawal", Map.of()), "status");
    }

    public void notifyStaff(String applicationNumber, String message) {
        field(send("POST", "/notifications/staff",
                Map.of("application_number", applicationNumber, "message", message)), "notification_id");
    }

    public void notifyTraveler(String applicationNumber, String traveler, String message) {
        field(send("POST", "/notifications/travelers",
                Map.of("application_number", applicationNumber, "traveler", traveler, "message", message)),
                "notification_id");
    }

    private String field(HttpResponse<String> r, String name) {
        if (r.statusCode() / 100 != 2) {
            throw new IllegalStateException("service answered " + r.statusCode() + ": " + r.body());
        }
        try {
            JsonNode n = JSON.readTree(r.body()).get(name);
            if (n == null || n.isNull()) {
                throw new IllegalStateException("missing field " + name + " in " + r.body());
            }
            return n.asText();
        } catch (IOException e) {
            throw new IllegalStateException("unreadable service answer: " + r.body(), e);
        }
    }

    private HttpResponse<String> send(String method, String path, Object body) {
        try {
            HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/json");
            if (body == null) {
                b.method(method, HttpRequest.BodyPublishers.noBody());
            } else {
                b.method(method, HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)));
            }
            return http.send(b.build(), HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        } catch (IOException e) {
            throw new IllegalStateException("service call failed: " + path, e);
        }
    }
}
