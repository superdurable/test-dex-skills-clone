package transfer;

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

/** Thin client of the provided warehouse system. Any non-200 answer throws so Dex retries. */
public class WarehouseApi {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String base;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    public WarehouseApi(String base) {
        this.base = base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    public long stock(String warehouse, String product) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(base + "/warehouse/stock?warehouse=" + enc(warehouse)
                + "&product=" + enc(product))).timeout(Duration.ofSeconds(15)).GET().build();
        return send(req).get("units").asLong();
    }

    public void ledgerNote(String ref, String transferId, String warehouse, String type, String product,
                           int qty, String note) throws Exception {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", transferId);
        b.put("warehouse", warehouse);
        b.put("note_type", type);
        b.put("product", product);
        b.put("quantity", qty);
        if (note != null) b.put("note", note);
        post("/warehouse/ledger-notes", b);
    }

    public void removeUnits(String ref, String transferId, String warehouse, String product, int qty) throws Exception {
        post("/warehouse/stock/removals", change(ref, transferId, warehouse, product, qty));
    }

    public void addUnits(String ref, String transferId, String warehouse, String product, int qty) throws Exception {
        post("/warehouse/stock/additions", change(ref, transferId, warehouse, product, qty));
    }

    public void reverse(String ref, String originalRef, String transferId) throws Exception {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("original_reference", originalRef);
        b.put("transfer_id", transferId);
        post("/warehouse/reversals", b);
    }

    private static Map<String, Object> change(String ref, String tid, String wh, String product, int qty) {
        Map<String, Object> b = new LinkedHashMap<>();
        b.put("reference", ref);
        b.put("transfer_id", tid);
        b.put("warehouse", wh);
        b.put("product", product);
        b.put("quantity", qty);
        return b;
    }

    private void post(String path, Map<String, Object> body) throws Exception {
        HttpRequest req = HttpRequest.newBuilder(URI.create(base + path)).timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body))).build();
        send(req);
    }

    private JsonNode send(HttpRequest req) throws Exception {
        HttpResponse<String> r = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (r.statusCode() != 200) {
            throw new IllegalStateException("warehouse system answered " + r.statusCode() + ": " + r.body());
        }
        return JSON.readTree(r.body());
    }
}
