package purchaseorder;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

final class FulfilmentService {
    private final URI endpoint;
    private final ObjectMapper json;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();

    FulfilmentService(String baseUrl, ObjectMapper json) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the fulfilment base URL");
        }
        this.endpoint = URI.create(baseUrl.replaceAll("/+$", "") + "/fulfilment/purchase-orders");
        this.json = json;
    }

    String handOff(String order, String runId) {
        try {
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .header("Idempotency-Key", "purchase-order-fulfilment-" + runId)
                    .POST(HttpRequest.BodyPublishers.ofByteArray(
                            json.writeValueAsBytes(Map.of("purchase_order_number", order))))
                    .build();
            HttpResponse<byte[]> response = client.send(request, HttpResponse.BodyHandlers.ofByteArray());
            int code = response.statusCode();
            if (code >= 400 && code < 500 && code != 408 && code != 409 && code != 425 && code != 429) {
                return null;
            }
            if (code != 200) {
                throw new IOException("Fulfilment returned HTTP " + code);
            }
            JsonNode body = json.readTree(response.body());
            String receipt = body.path("fulfilment_number").textValue();
            if (!order.equals(body.path("purchase_order_number").textValue())
                    || receipt == null || receipt.isBlank()) {
                throw new IOException("Fulfilment returned an invalid receipt");
            }
            return receipt;
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Fulfilment call interrupted", e);
        }
    }
}
