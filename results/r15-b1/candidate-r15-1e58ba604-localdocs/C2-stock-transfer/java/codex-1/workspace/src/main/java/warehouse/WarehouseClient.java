package warehouse;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import warehouse.TransferFlow.TransferRequest;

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

final class WarehouseClient {
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(10);

    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3))
            .build();
    private final ObjectMapper json = new ObjectMapper();

    WarehouseClient(URI baseUrl) {
        if (baseUrl.getHost() == null
                || !("http".equals(baseUrl.getScheme()) || "https".equals(baseUrl.getScheme()))
                || baseUrl.getQuery() != null || baseUrl.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL.");
        }
        this.baseUrl = baseUrl.toString().replaceAll("/+$", "");
    }

    long sourceUnits(TransferRequest transfer) throws IOException, InterruptedException {
        String path = "/warehouse/stock?warehouse=" + encode(transfer.sourceWarehouse())
                + "&product=" + encode(transfer.product());
        var response = send(request(path).GET().build());
        JsonNode units = json.readTree(response).path("units");
        if (!units.isIntegralNumber() || !units.canConvertToLong()) {
            throw new IOException("Warehouse stock response has no valid unit count.");
        }
        return units.longValue();
    }

    void apply(String transferId, TransferRequest transfer, TransferFlow.Stage stage)
            throws IOException, InterruptedException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("reference", stage.reference(transferId));
        body.put("transfer_id", transferId);
        body.put("warehouse", stage.atSource ? transfer.sourceWarehouse() : transfer.destinationWarehouse());
        body.put("product", transfer.product());
        body.put("quantity", transfer.quantity());
        if (stage.noteType != null) {
            body.put("note_type", stage.noteType);
            if (transfer.note() != null) {
                body.put("note", transfer.note());
            }
        }
        post(stage.path, body);
    }

    void reverse(String transferId, TransferFlow.Stage stage) throws IOException, InterruptedException {
        String original = stage.reference(transferId);
        post("/warehouse/reversals", Map.of(
                "reference", original + ":reverse",
                "original_reference", original,
                "transfer_id", transferId));
    }

    private void post(String path, Map<String, Object> body) throws IOException, InterruptedException {
        send(request(path)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)))
                .build());
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(REQUEST_TIMEOUT)
                .header("Accept", "application/json");
    }

    private String send(HttpRequest request) throws IOException, InterruptedException {
        if (Thread.currentThread().isInterrupted()) {
            throw new InterruptedException("Warehouse request canceled.");
        }
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException("Warehouse " + request.uri().getPath() + " returned HTTP "
                    + response.statusCode());
        }
        return response.body();
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
