package shelter;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.concurrent.CancellationException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

final class VisitService {
    enum Status { SCHEDULED, PASS, FAIL, CANCELLED }

    private static final Duration CALL_TIMEOUT = Duration.ofSeconds(8);
    private final String visitsUrl;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();

    VisitService(String baseUrl, ObjectMapper json) {
        URI base = URI.create(baseUrl);
        if (!("http".equals(base.getScheme()) || "https".equals(base.getScheme()))
                || base.getHost() == null || base.getQuery() != null || base.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.visitsUrl = baseUrl.replaceAll("/+$", "") + "/visits/home-visits";
        this.json = json;
    }

    void book(HomeVisitFlow.Visit visit, String reference) {
        Map<String, String> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("visit_number", visit.visitNumber());
        if (visit.applicationNumber() != null) body.put("application_number", visit.applicationNumber());
        if (visit.applicant() != null) body.put("applicant", visit.applicant());
        if (visit.animal() != null) body.put("animal", visit.animal());
        call(request(visitsUrl).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(encode(body))).build());
    }

    Status status(String number) {
        return call(request(visitsUrl + "/" + number).GET().build());
    }

    Status cancel(String number) {
        return call(request(visitsUrl + "/" + number + "/cancellation")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{}")).build());
    }

    private HttpRequest.Builder request(String url) {
        return HttpRequest.newBuilder(URI.create(url)).timeout(CALL_TIMEOUT)
                .header("Accept", "application/json");
    }

    private String encode(Map<String, String> body) {
        try {
            return json.writeValueAsString(body);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        }
    }

    private Status call(HttpRequest request) {
        try {
            return send(request);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new CancellationException("Visit service call interrupted");
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        }
    }

    private Status send(HttpRequest request) throws IOException, InterruptedException {
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException("Visit service returned HTTP " + response.statusCode());
        }
        String status = json.readTree(response.body()).path("status").asText();
        return switch (status) {
            case "scheduled" -> Status.SCHEDULED;
            case "pass" -> Status.PASS;
            case "fail" -> Status.FAIL;
            case "cancelled" -> Status.CANCELLED;
            default -> throw new IOException("Unrecognized visit service status");
        };
    }
}
