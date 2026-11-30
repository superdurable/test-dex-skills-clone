package com.library.migration;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.library.migration.Dtos.CatalogRecord;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** HTTP access to the provided old catalog export and the new catalog. */
public class CatalogServices {
    /** The provider answered, and repeating the call cannot succeed (client error). */
    public static final class PermanentException extends RuntimeException {
        public PermanentException(String message) { super(message); }
    }

    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final ObjectMapper mapper = new ObjectMapper();

    public CatalogServices(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** One fetched export page and the cursor of the next one (null on the last page). */
    public record FetchedPage(List<CatalogRecord> records, String nextCursor) {}

    /** Fetch one export page; a page can take up to a minute. A read, so safe to repeat. */
    public FetchedPage fetchPage(String branchId, String cursor) throws IOException, InterruptedException {
        String url = baseUrl + "/old-catalog/branches/" + enc(branchId) + "/export"
                + (cursor == null ? "" : "?cursor=" + enc(cursor));
        HttpResponse<String> response = http.send(
                HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofMinutes(3)).GET().build(),
                HttpResponse.BodyHandlers.ofString());
        check(response, "export page at cursor " + cursor);
        JsonNode body = mapper.readTree(response.body());
        List<CatalogRecord> records = new ArrayList<>();
        for (JsonNode r : body.path("records")) {
            records.add(new CatalogRecord(
                    r.path("record_number").asLong(),
                    r.path("title").asText(),
                    r.hasNonNull("refers_to_record_number") ? r.get("refers_to_record_number").asLong() : null));
        }
        JsonNode next = body.get("next_cursor");
        return new FetchedPage(records, next == null || next.isNull() ? null : next.asText());
    }

    /** Write one record; the new catalog ignores a repeated write of the same record number. */
    public void writeRecord(String branchId, CatalogRecord record) throws IOException, InterruptedException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("record_number", record.recordNumber());
        body.put("branch_id", branchId);
        body.put("title", record.title());
        body.put("refers_to_record_number", record.refersToRecordNumber());
        HttpResponse<String> response = http.send(
                HttpRequest.newBuilder(URI.create(baseUrl + "/new-catalog/records"))
                        .timeout(Duration.ofSeconds(30))
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(body)))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
        check(response, "write record " + record.recordNumber());
    }

    private static void check(HttpResponse<String> response, String what) {
        int s = response.statusCode();
        if (s >= 200 && s < 300) return;
        String msg = what + " failed with HTTP " + s + ": " + response.body();
        if (s >= 400 && s < 500 && s != 408 && s != 429) throw new PermanentException(msg);
        throw new IllegalStateException(msg); // transient: Dex retries
    }

    private static String enc(String v) { return URLEncoder.encode(v, StandardCharsets.UTF_8); }
}
