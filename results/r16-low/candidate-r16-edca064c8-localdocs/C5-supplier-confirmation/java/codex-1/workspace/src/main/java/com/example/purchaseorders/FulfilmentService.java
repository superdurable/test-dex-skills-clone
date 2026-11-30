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

final class FulfilmentService {
    private final URI endpoint;
    private final HttpClient client = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(3)).build();
    private final ObjectMapper json;

    FulfilmentService(String baseUrl, ObjectMapper json) {
        if (baseUrl == null || baseUrl.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL is required");
        }
        URI base = URI.create(baseUrl);
        if (!("http".equals(base.getScheme()) || "https".equals(base.getScheme()))
                || base.getHost() == null || base.getQuery() != null || base.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        endpoint = URI.create(baseUrl.replaceFirst("/+$", "") + "/fulfilment/purchase-orders");
        this.json = json;
    }

    String submit(String orderNumber) {
        try {
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(Duration.ofSeconds(10))
                    .header("Content-Type", "application/json")
                    .header("Idempotency-Key", "purchase-order-fulfilment:" + orderNumber)
                    .POST(HttpRequest.BodyPublishers.ofString(
                            json.writeValueAsString(Map.of("purchase_order_number", orderNumber))))
                    .build();
            HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
            int status = response.statusCode();
            if (status >= 400 && status < 500 && status != 408 && status != 429) {
                throw new Rejected("Fulfilment rejected the order (HTTP " + status + ")");
            }
            if (status != 200) {
                throw new IllegalStateException("Fulfilment returned HTTP " + status);
            }

            JsonNode body = json.readTree(response.body());
            JsonNode reference = body == null ? null : body.get("fulfilment_number");
            if (reference == null || !reference.isTextual() || reference.textValue().isBlank()
                    || !orderNumber.equals(body.path("purchase_order_number").asText())) {
                throw new IllegalStateException("Fulfilment returned an invalid receipt");
            }
            return reference.textValue();
        } catch (IOException failure) {
            throw new IllegalStateException("Fulfilment request failed", failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Fulfilment request was interrupted", interrupted);
        }
    }

    static final class Rejected extends RuntimeException {
        Rejected(String message) {
            super(message);
        }
    }
}
