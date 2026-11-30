package com.example.purchaseorders;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

public final class FulfilmentService {
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build();
    private final URI endpoint;
    private final ObjectMapper json;

    public FulfilmentService(String baseUrl, ObjectMapper json) {
        this.json = json;
        endpoint = URI.create(baseUrl.replaceAll("/+$", "") + "/fulfilment/purchase-orders");
    }

    String submit(String orderNumber) throws IOException, InterruptedException, Rejected {
        HttpRequest request = HttpRequest.newBuilder(endpoint)
                .timeout(Duration.ofSeconds(8))
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .header("Idempotency-Key", "purchase-order-" + orderNumber)
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(
                        Map.of("purchase_order_number", orderNumber))))
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        int code = response.statusCode();
        if (code >= 400 && code < 500 && code != 408 && code != 429) {
            throw new Rejected("Fulfilment rejected purchase order " + orderNumber + " with HTTP " + code);
        }
        if (code != 200) {
            throw new IOException("Fulfilment returned HTTP " + code);
        }
        JsonNode body = json.readTree(response.body());
        JsonNode number = body.path("fulfilment_number");
        if (!number.isTextual() || number.asText().isBlank()
                || !orderNumber.equals(body.path("purchase_order_number").asText())) {
            throw new IOException("Invalid fulfilment receipt for purchase order " + orderNumber);
        }
        return number.asText();
    }

    static final class Rejected extends Exception {
        Rejected(String message) {
            super(message);
        }
    }
}
