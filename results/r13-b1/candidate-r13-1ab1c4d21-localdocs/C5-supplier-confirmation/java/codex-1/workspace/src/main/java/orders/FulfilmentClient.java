package orders;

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

public final class FulfilmentClient {
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper json;
    private final URI endpoint;

    public FulfilmentClient(String baseUrl, ObjectMapper json) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the fulfilment service base URL");
        }
        this.endpoint = URI.create(baseUrl.replaceAll("/+$", "") + "/fulfilment/purchase-orders");
        if (endpoint.getHost() == null
                || !("http".equals(endpoint.getScheme()) || "https".equals(endpoint.getScheme()))) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
        }
        this.json = json;
    }

    public String submit(String number, String idempotencyKey) {
        try {
            String body = json.writeValueAsString(Map.of("purchase_order_number", number));
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .header("Idempotency-Key", idempotencyKey)
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IllegalStateException("Fulfilment returned HTTP " + response.statusCode());
            }
            JsonNode value = json.readTree(response.body());
            String receipt = value.path("fulfilment_number").asText("");
            if (receipt.isBlank() || !number.equals(value.path("purchase_order_number").asText())) {
                throw new IllegalStateException("Fulfilment returned an invalid receipt");
            }
            return receipt;
        } catch (IOException failure) {
            throw new UncheckedIOException("Could not submit the order to fulfilment", failure);
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Fulfilment request was interrupted", failure);
        }
    }
}
