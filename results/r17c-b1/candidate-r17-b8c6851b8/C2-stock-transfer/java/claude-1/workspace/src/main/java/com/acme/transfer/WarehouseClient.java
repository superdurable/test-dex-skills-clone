package com.acme.transfer;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/** HTTP client for the provided warehouse system. Any non-200 answer or I/O error throws, so Dex retries. */
public class WarehouseClient {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private final String base;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public WarehouseClient(String base) {
        this.base = base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
    }

    public static WarehouseClient fromEnv() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        return new WarehouseClient(url);
    }

    public long stock(String warehouse, String product) {
        String q = "?warehouse=" + enc(warehouse) + "&product=" + enc(product);
        HttpRequest r = HttpRequest.newBuilder(URI.create(base + "/warehouse/stock" + q))
                .timeout(Duration.ofSeconds(15)).GET().build();
        return send(r).get("units").asLong();
    }

    public String ledgerNote(String ref, String transferId, String warehouse, String type, String product, int qty, String note) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", transferId);
        b.put("warehouse", warehouse);
        b.put("note_type", type);
        b.put("product", product);
        b.put("quantity", qty);
        if (note != null) b.put("note", note);
        return post("/warehouse/ledger-notes", b).path("note_number").asText();
    }

    public String removeUnits(String ref, String transferId, String warehouse, String product, int qty) {
        return post("/warehouse/stock/removals", stockBody(ref, transferId, warehouse, product, qty)).path("movement_number").asText();
    }

    public String addUnits(String ref, String transferId, String warehouse, String product, int qty) {
        return post("/warehouse/stock/additions", stockBody(ref, transferId, warehouse, product, qty)).path("movement_number").asText();
    }

    public String reverse(String ref, String originalRef, String transferId) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("original_reference", originalRef);
        b.put("transfer_id", transferId);
        return post("/warehouse/reversals", b).path("reversal_number").asText();
    }

    private static Map<String, Object> stockBody(String ref, String transferId, String warehouse, String product, int qty) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", transferId);
        b.put("warehouse", warehouse);
        b.put("product", product);
        b.put("quantity", qty);
        return b;
    }

    private JsonNode post(String path, Object body) {
        try {
            HttpRequest r = HttpRequest.newBuilder(URI.create(base + path))
                    .timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(MAPPER.writeValueAsString(body))).build();
            return send(r);
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            throw new IllegalStateException(e);
        }
    }

    private JsonNode send(HttpRequest r) {
        try {
            HttpResponse<String> resp = http.send(r, HttpResponse.BodyHandlers.ofString());
            if (resp.statusCode() != 200) {
                throw new WarehouseException("warehouse answered " + resp.statusCode() + ": " + resp.body());
            }
            return MAPPER.readTree(resp.body());
        } catch (java.io.IOException e) {
            throw new WarehouseException("warehouse call failed: " + e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new WarehouseException("interrupted");
        }
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    public static class WarehouseException extends RuntimeException {
        public WarehouseException(String m) { super(m); }
    }
}
