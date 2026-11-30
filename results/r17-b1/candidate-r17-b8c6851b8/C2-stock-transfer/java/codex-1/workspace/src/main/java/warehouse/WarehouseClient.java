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
import java.util.concurrent.CancellationException;

import static warehouse.TransferFlow.Operation;
import static warehouse.TransferFlow.Request;

final class WarehouseClient {
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(10);
    private final URI base;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(REQUEST_TIMEOUT).build();
    private final ObjectMapper json = new ObjectMapper();

    WarehouseClient(String baseUrl) {
        base = URI.create(baseUrl);
        if (!("http".equals(base.getScheme()) || "https".equals(base.getScheme())) || base.getHost() == null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
        }
    }

    long stock(String warehouse, String product) {
        String query = "?warehouse=" + encode(warehouse) + "&product=" + encode(product);
        String body = send(request("/warehouse/stock" + query).GET().build());
        try {
            JsonNode units = json.readTree(body).path("units");
            if (units.isIntegralNumber() && units.canConvertToLong()) {
                return units.longValue();
            }
            throw new WarehouseException("Warehouse returned an invalid stock quantity");
        } catch (IOException malformed) {
            throw new WarehouseException("Warehouse returned invalid stock JSON", malformed);
        }
    }

    void write(Operation operation, String transferId, Request transfer) {
        String path = switch (operation) {
            case DISPATCH_NOTE, ARRIVAL_NOTE -> "/warehouse/ledger-notes";
            case REMOVE_UNITS -> "/warehouse/stock/removals";
            case ADD_UNITS -> "/warehouse/stock/additions";
        };
        String warehouse = switch (operation) {
            case DISPATCH_NOTE, REMOVE_UNITS -> transfer.sourceWarehouse();
            case ARRIVAL_NOTE, ADD_UNITS -> transfer.destinationWarehouse();
        };
        ObjectNode body = json.createObjectNode()
                .put("reference", operation.reference(transferId))
                .put("transfer_id", transferId)
                .put("warehouse", warehouse)
                .put("product", transfer.product())
                .put("quantity", transfer.quantity());
        if (operation == Operation.DISPATCH_NOTE || operation == Operation.ARRIVAL_NOTE) {
            body.put("note_type", operation == Operation.DISPATCH_NOTE ? "dispatch" : "arrival");
            if (transfer.note() != null) {
                body.put("note", transfer.note());
            }
        }
        post(path, body);
    }

    void reverse(Operation operation, String transferId) {
        String original = operation.reference(transferId);
        post("/warehouse/reversals", json.createObjectNode()
                .put("reference", original + ":reverse")
                .put("original_reference", original)
                .put("transfer_id", transferId));
    }

    private void post(String path, ObjectNode body) {
        send(request(path).header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString())).build());
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(base.resolve(path)).timeout(REQUEST_TIMEOUT)
                .header("Accept", "application/json");
    }

    private String send(HttpRequest request) {
        try {
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new WarehouseException(request.uri().getPath() + " returned HTTP " + response.statusCode());
            }
            return response.body();
        } catch (IOException failure) {
            throw new WarehouseException("Warehouse request failed for " + request.uri().getPath(), failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new CancellationException("Warehouse request interrupted");
        }
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8);
    }

    static final class WarehouseException extends RuntimeException {
        WarehouseException(String message) {
            super(message);
        }

        WarehouseException(String message, Throwable cause) {
            super(message, cause);
        }
    }
}
