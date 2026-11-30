package com.acme.po;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

/** Calls the provided fulfilment service. */
public class FulfilmentClient {
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final ObjectMapper mapper = new ObjectMapper();

    public FulfilmentClient(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** Returns the fulfilment number; throws on any failure so Dex retries. */
    public String handOver(String purchaseOrderNumber) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/fulfilment/purchase-orders"))
                .timeout(Duration.ofSeconds(20))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(
                        mapper.writeValueAsString(Map.of("purchase_order_number", purchaseOrderNumber))))
                .build();
        HttpResponse<String> res = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (res.statusCode() != 200) {
            throw new IllegalStateException("fulfilment returned " + res.statusCode() + ": " + res.body());
        }
        String number = mapper.readTree(res.body()).path("fulfilment_number").asText(null);
        if (number == null) throw new IllegalStateException("fulfilment response without number");
        return number;
    }
}
