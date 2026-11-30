package org.library.migration;

import com.fasterxml.jackson.databind.DeserializationFeature;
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
import java.util.List;
import java.util.Map;

/** HTTP access to the provided old-catalog export and new catalog services. */
public class CatalogServices {
    private static final ObjectMapper MAPPER =
            new ObjectMapper().configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false);

    public record ExportPage(String nextCursor, List<CatalogRecord> records) {}

    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    public CatalogServices(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** Read-only, so safe to repeat. A page can take up to a minute. */
    public ExportPage fetchPage(String branchId, String cursor) throws IOException, InterruptedException {
        String url = baseUrl + "/old-catalog/branches/" + URLEncoder.encode(branchId, StandardCharsets.UTF_8) + "/export";
        if (cursor != null) {
            url += "?cursor=" + URLEncoder.encode(cursor, StandardCharsets.UTF_8);
        }
        HttpRequest req = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMinutes(3)).GET().build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("export returned " + resp.statusCode() + ": " + resp.body());
        }
        Map<?, ?> tree = MAPPER.readValue(resp.body(), Map.class);
        Object next = tree.get("next_cursor");
        List<CatalogRecord> records = MAPPER.convertValue(tree.get("records"),
                MAPPER.getTypeFactory().constructCollectionType(List.class, CatalogRecord.class));
        return new ExportPage(next == null ? null : next.toString(), records);
    }

    /** Idempotent: the new catalog ignores a repeated write of the same record_number. */
    public void writeRecord(String branchId, CatalogRecord r) throws IOException, InterruptedException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("record_number", r.recordNumber());
        body.put("branch_id", branchId);
        body.put("title", r.title());
        body.put("refers_to_record_number", r.refersToRecordNumber());
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/new-catalog/records"))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(MAPPER.writeValueAsString(body)))
                .build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("new catalog returned " + resp.statusCode() + ": " + resp.body());
        }
    }
}
