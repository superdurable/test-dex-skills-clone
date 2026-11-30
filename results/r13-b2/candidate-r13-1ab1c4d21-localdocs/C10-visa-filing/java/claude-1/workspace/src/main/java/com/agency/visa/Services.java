package com.agency.visa;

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
public final class Services {
    public static final class ServiceException extends RuntimeException {
        public ServiceException(String message) {
            super(message);
        }
    }

    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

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

    /** Submits with a caller-chosen reference; repeats with the same reference are one submission. */
    public String submitApplication(String reference, VisaApplication app) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("application_number", app.applicationNumber());
        body.put("traveler", app.traveler());
        body.put("documents", app.documents() == null ? List.of() : app.documents());
        return text(post("/portal/applications", body), "case_number");
    }

    /** Returns received, in review, approved, or refused. */
    public String checkStatus(String caseNumber) {
        return text(get("/portal/cases/" + caseNumber + "/security-check"), "status");
    }

    public void withdraw(String caseNumber) {
        post("/portal/cases/" + caseNumber + "/withdrawal", Map.of());
    }

    public void notifyStaff(String applicationNumber, String message) {
        post("/notifications/staff", Map.of("application_number", applicationNumber, "message", message));
    }

    public void notifyTraveler(String applicationNumber, String traveler, String message) {
        post("/notifications/travelers",
                Map.of("application_number", applicationNumber, "traveler", traveler, "message", message));
    }

    private Map<?, ?> get(String path) {
        return send(HttpRequest.newBuilder(URI.create(baseUrl + path)).timeout(Duration.ofSeconds(15)).GET().build());
    }

    private Map<?, ?> post(String path, Map<String, ?> body) {
        try {
            return send(HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                    .build());
        } catch (IOException e) {
            throw new ServiceException(e.getMessage());
        }
    }

    private Map<?, ?> send(HttpRequest request) {
        try {
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            Map<?, ?> parsed = response.body().isBlank() ? Map.of() : JSON.readValue(response.body(), Map.class);
            if (response.statusCode() / 100 != 2) {
                throw new ServiceException(request.uri().getPath() + " -> HTTP " + response.statusCode() + ": "
                        + parsed.get("error"));
            }
            return parsed;
        } catch (IOException e) {
            throw new ServiceException(request.uri().getPath() + ": " + e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new ServiceException("interrupted");
        }
    }

    private static String text(Map<?, ?> map, String key) {
        Object value = map.get(key);
        if (value == null) {
            throw new ServiceException("response lacks " + key);
        }
        return value.toString();
    }
}
