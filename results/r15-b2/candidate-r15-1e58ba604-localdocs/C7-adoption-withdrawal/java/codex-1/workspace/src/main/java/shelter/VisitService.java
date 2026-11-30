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
import java.util.Locale;
import java.util.Objects;

final class VisitService {
    enum Status { SCHEDULED, PASS, FAIL, CANCELLED }

    private final URI visits;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build();

    VisitService(String baseUrl, ObjectMapper json) {
        this.visits = URI.create(Objects.requireNonNull(baseUrl, "DEX_TEST_SERVICES_URL")
                .replaceAll("/+$", "") + "/visits/home-visits");
        this.json = json;
    }

    Status book(HomeVisitFlow.Visit visit, String reference) throws IOException, InterruptedException {
        var body = json.createObjectNode()
                .put("visit_number", visit.visitNumber())
                .put("reference", reference);
        if (visit.applicationNumber() != null) body.put("application_number", visit.applicationNumber());
        if (visit.applicant() != null) body.put("applicant", visit.applicant());
        if (visit.animal() != null) body.put("animal", visit.animal());
        return send(request(visits).POST(HttpRequest.BodyPublishers.ofString(body.toString())).build());
    }

    Status status(String number) throws IOException, InterruptedException {
        return send(request(visitUri(number, "")).GET().build());
    }

    Status cancel(String number) throws IOException, InterruptedException {
        return send(request(visitUri(number, "/cancellation"))
                .POST(HttpRequest.BodyPublishers.ofString("{}")).build());
    }

    private URI visitUri(String number, String suffix) {
        return URI.create(visits + "/" + URLEncoder.encode(number, StandardCharsets.UTF_8)
                .replace("+", "%20") + suffix);
    }

    private HttpRequest.Builder request(URI uri) {
        return HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(8))
                .header("Content-Type", "application/json").header("Accept", "application/json");
    }

    private Status send(HttpRequest request) throws IOException, InterruptedException {
        var response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException("Visit service returned HTTP " + response.statusCode());
        }
        JsonNode body = json.readTree(response.body());
        try {
            return Status.valueOf(body.path("status").asText().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException invalid) {
            throw new IOException("Visit service returned an unknown status", invalid);
        }
    }
}
