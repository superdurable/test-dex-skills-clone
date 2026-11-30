package com.acme.po;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

/** Calls the provided fulfilment service. */
public class FulfilmentClient {
    private final String baseUrl;
    private final HttpClient http = HttpClient.newHttpClient();
    private final ObjectMapper mapper = new ObjectMapper();

    public FulfilmentClient(String baseUrl) { this.baseUrl = baseUrl; }

    /** Returns the fulfilment number; throws on any failure so Dex retries. */
    public String handOver(String purchaseOrderNumber) throws Exception {
        String body = mapper.writeValueAsString(java.util.Map.of("purchase_order_number", purchaseOrderNumber));
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/fulfilment/purchase-orders"))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body)).build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() / 100 != 2) {
            throw new IllegalStateException("fulfilment returned " + resp.statusCode() + ": " + resp.body());
        }
        JsonNode n = mapper.readTree(resp.body());
        return n.get("fulfilment_number").asText();
    }
}
