package com.acme.transfer;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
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

/** Thin HTTP client for the provided warehouse system. Every failure is thrown so Dex retries it. */
public class WarehouseClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final String base;

    public WarehouseClient(String base) {
        this.base = base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    public int stock(String warehouse, String product) {
        HttpRequest req = HttpRequest.newBuilder(URI.create(base + "/warehouse/stock?warehouse=" + enc(warehouse)
                + "&product=" + enc(product))).timeout(Duration.ofSeconds(15)).GET().build();
        return send(req).get("units").asInt();
    }

    public void writeNote(String ref, String transferId, String warehouse, String type, String product, int qty, String note) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", transferId);
        b.put("warehouse", warehouse);
        b.put("note_type", type);
        b.put("product", product);
        b.put("quantity", qty);
        if (note != null && !note.isBlank()) b.put("note", note);
        post("/warehouse/ledger-notes", b);
    }

    public void removeUnits(String ref, String transferId, String warehouse, String product, int qty) {
        post("/warehouse/stock/removals", change(ref, transferId, warehouse, product, qty));
    }

    public void addUnits(String ref, String transferId, String warehouse, String product, int qty) {
        post("/warehouse/stock/additions", change(ref, transferId, warehouse, product, qty));
    }

    public void reverse(String ref, String originalRef, String transferId) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("original_reference", originalRef);
        b.put("transfer_id", transferId);
        post("/warehouse/reversals", b);
    }

    private static Map<String, Object> change(String ref, String transferId, String warehouse, String product, int qty) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", transferId);
        b.put("warehouse", warehouse);
        b.put("product", product);
        b.put("quantity", qty);
        return b;
    }

    private JsonNode post(String path, Map<String, Object> body) {
        try {
            HttpRequest req = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(15))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body))).build();
            return send(req);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        }
    }

    private JsonNode send(HttpRequest req) {
        try {
            HttpResponse<String> r = http.send(req, HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() / 100 != 2) {
                throw new WarehouseException("warehouse " + req.uri().getPath() + " -> HTTP " + r.statusCode() + " " + r.body());
            }
            return JSON.readTree(r.body());
        } catch (IOException e) {
            throw new WarehouseException("warehouse call failed: " + e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new WarehouseException("interrupted");
        }
    }

    public static class WarehouseException extends RuntimeException {
        public WarehouseException(String m) { super(m); }
    }
}
