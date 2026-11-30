package shelter;

import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

final class VisitService {
    enum Status { SCHEDULED, PASS, FAIL, CANCELLED }

    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper json = new ObjectMapper();
    private final String visitsUrl;

    VisitService(String baseUrl) {
        URI uri = URI.create(baseUrl);
        if (uri.getHost() == null || !("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
        }
        visitsUrl = baseUrl.replaceAll("/+$", "") + "/visits/home-visits";
    }

    Status book(HomeVisitFlow.Visit visit, String reference) {
        Map<String, String> fields = new LinkedHashMap<>();
        fields.put("visit_number", visit.visitNumber());
        fields.put("reference", reference);
        if (visit.applicationNumber() != null) fields.put("application_number", visit.applicationNumber());
        if (visit.applicant() != null) fields.put("applicant", visit.applicant());
        if (visit.animal() != null) fields.put("animal", visit.animal());
        try {
            return send(visit.visitNumber(), request(visitsUrl)
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(fields)))
                    .build());
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    Status status(String number) {
        return send(number, request(visitsUrl + "/" + number).GET().build());
    }

    Status cancel(String number) {
        return send(number, request(visitsUrl + "/" + number + "/cancellation")
                .POST(HttpRequest.BodyPublishers.ofString("{}")).build());
    }

    private HttpRequest.Builder request(String url) {
        return HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(10))
                .header("Content-Type", "application/json")
                .header("Accept", "application/json");
    }

    private Status send(String number, HttpRequest request) {
        try {
            var response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IllegalStateException("Visit service returned HTTP " + response.statusCode());
            }
            var body = json.readTree(response.body());
            if (!number.equals(body.path("visit_number").asText())) {
                throw new IllegalStateException("Visit service returned an unexpected visit number");
            }
            return Status.valueOf(body.path("status").asText().toUpperCase(Locale.ROOT));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Visit service request interrupted", e);
        }
    }
}
