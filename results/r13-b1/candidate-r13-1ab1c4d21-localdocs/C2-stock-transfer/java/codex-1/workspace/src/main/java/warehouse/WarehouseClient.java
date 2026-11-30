package warehouse;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

final class WarehouseClient {
    static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(10);

    private final String baseUrl;
    private final HttpClient http;
    private final ObjectMapper json;

    WarehouseClient(String baseUrl, HttpClient http, ObjectMapper json) {
        URI uri = URI.create(baseUrl);
        if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getRawQuery() != null || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.http = http;
        this.json = json;
    }

    long stock(TransferRequest transfer, Duration timeout) {
        String path = "/warehouse/stock?warehouse=" + encode(transfer.sourceWarehouse())
                + "&product=" + encode(transfer.product());
        String response = send(request(path, timeout).GET().build(), transfer.sourceWarehouse());
        try {
            JsonNode units = json.readTree(response).path("units");
            if (!units.isIntegralNumber() || !units.canConvertToLong()) {
                throw new IllegalStateException("Warehouse stock response is missing an integer unit count");
            }
            return units.longValue();
        } catch (IOException e) {
            throw new IllegalStateException("Could not read warehouse stock response", e);
        }
    }

    void write(String id, TransferRequest transfer, TransferFlow.Operation operation, Duration timeout) {
        String reference = operation.reference(id);
        String warehouse = operation.source ? transfer.sourceWarehouse() : transfer.destinationWarehouse();
        ObjectNode body = json.createObjectNode()
                .put("reference", reference)
                .put("transfer_id", id)
                .put("warehouse", warehouse)
                .put("product", transfer.product())
                .put("quantity", transfer.quantity());
        if (operation.noteType != null) {
            body.put("note_type", operation.noteType);
            if (transfer.note() != null) {
                body.put("note", transfer.note());
            }
        }
        post(operation.path, body, reference, timeout);
    }

    void reverse(String id, TransferFlow.Operation operation, Duration timeout) {
        String original = operation.reference(id);
        String reference = original + ":reverse";
        ObjectNode body = json.createObjectNode()
                .put("reference", reference)
                .put("original_reference", original)
                .put("transfer_id", id);
        post("/warehouse/reversals", body, reference, timeout);
    }

    private void post(String path, ObjectNode body, String reference, Duration timeout) {
        send(request(path, timeout)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
                .build(), reference);
    }

    private HttpRequest.Builder request(String path, Duration timeout) {
        return HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(timeout)
                .header("Accept", "application/json");
    }

    private String send(HttpRequest request, String reference) {
        try {
            HttpResponse<String> reply = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (reply.statusCode() != 200) {
                throw new IllegalStateException("Warehouse returned HTTP " + reply.statusCode() + " for " + reference);
            }
            return reply.body();
        } catch (IOException e) {
            throw new IllegalStateException("Warehouse request outcome unknown for " + reference, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Warehouse call interrupted for " + reference, e);
        }
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }
}
