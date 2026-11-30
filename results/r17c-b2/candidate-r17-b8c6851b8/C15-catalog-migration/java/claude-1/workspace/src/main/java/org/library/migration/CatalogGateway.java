package org.library.migration;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.library.migration.Dtos.CatalogRecord;

/** HTTP access to the provided old-catalog export and new-catalog write services. */
public class CatalogGateway {
    public record Page(List<CatalogRecord> records, String nextCursor) {}

    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final ObjectMapper mapper = new ObjectMapper();

    public CatalogGateway(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** Fetches one export page; a page can take up to a minute. Read-only, safe to repeat. */
    public Page fetchPage(String branchId, String cursor) throws IOException, InterruptedException {
        String url = baseUrl + "/old-catalog/branches/" + URLEncoder.encode(branchId, StandardCharsets.UTF_8) + "/export";
        if (cursor != null) {
            url += "?cursor=" + URLEncoder.encode(cursor, StandardCharsets.UTF_8);
        }
        HttpRequest req = HttpRequest.newBuilder(URI.create(url)).timeout(Duration.ofSeconds(150)).GET().build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("export returned " + resp.statusCode() + ": " + resp.body());
        }
        JsonNode root = mapper.readTree(resp.body());
        List<CatalogRecord> records = new ArrayList<>();
        for (JsonNode r : root.path("records")) {
            records.add(new CatalogRecord(
                    r.path("record_number").asLong(),
                    r.path("title").asText(),
                    r.hasNonNull("refers_to_record_number") ? r.get("refers_to_record_number").asLong() : null));
        }
        JsonNode next = root.get("next_cursor");
        return new Page(records, next == null || next.isNull() ? null : next.asText());
    }

    /** Writes one record. The record number is the reference; a repeat is ignored by the new catalog. */
    public void writeRecord(String branchId, CatalogRecord r) throws IOException, InterruptedException {
        ObjectNode body = mapper.createObjectNode();
        body.put("record_number", r.recordNumber());
        body.put("branch_id", branchId);
        body.put("title", r.title());
        if (r.refersToRecordNumber() == null) {
            body.putNull("refers_to_record_number");
        } else {
            body.put("refers_to_record_number", r.refersToRecordNumber());
        }
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + "/new-catalog/records"))
                .timeout(Duration.ofSeconds(30))
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body.toString()))
                .build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException("new catalog returned " + resp.statusCode() + ": " + resp.body());
        }
    }
}
