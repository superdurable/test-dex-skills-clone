package library.migration;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;

final class CatalogServices {
    record CatalogRecord(
            @JsonProperty("record_number") Long recordNumber,
            String title,
            @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    record Page(
            @JsonProperty("branch_id") String branchId,
            @JsonProperty(value = "next_cursor", required = true) String nextCursor,
            List<CatalogRecord> records) {}

    private record WriteRequest(
            @JsonProperty("record_number") long recordNumber,
            @JsonProperty("branch_id") String branchId,
            String title,
            @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    private record WriteResult(@JsonProperty("record_number") Long recordNumber) {}

    private final String baseUrl;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    CatalogServices(String url, ObjectMapper json) {
        this.baseUrl = url.replaceAll("/+$", "");
        this.json = json;
    }

    Page fetchPage(String branch, String cursor) throws IOException, InterruptedException {
        String endpoint = "/old-catalog/branches/" + encode(branch) + "/export";
        if (cursor != null) {
            endpoint += "?cursor=" + encode(cursor);
        }
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + endpoint))
                .timeout(Duration.ofSeconds(75))
                .header("Accept", "application/json")
                .GET()
                .build();
        Page page = json.readValue(send(request, "Export page"), Page.class);
        if (page == null || !branch.equals(page.branchId()) || page.records() == null
                || page.records().size() > 500
                || page.records().stream().anyMatch(record -> record == null
                        || record.recordNumber() == null || record.title() == null)) {
            throw new IOException("Invalid export page for branch " + branch);
        }
        return page;
    }

    void writeRecord(String branch, CatalogRecord record) throws IOException, InterruptedException {
        var body = new WriteRequest(record.recordNumber(), branch, record.title(), record.refersToRecordNumber());
        HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + "/new-catalog/records"))
                .timeout(Duration.ofSeconds(10))
                .header("Accept", "application/json")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(json.writeValueAsBytes(body)))
                .build();
        WriteResult result = json.readValue(send(request, "Write record " + record.recordNumber()), WriteResult.class);
        if (result == null || !record.recordNumber().equals(result.recordNumber())) {
            throw new IOException("New catalog returned an unexpected record number for " + record.recordNumber());
        }
    }

    private byte[] send(HttpRequest request, String operation) throws IOException, InterruptedException {
        var response = http.send(request, HttpResponse.BodyHandlers.ofByteArray());
        if (response.statusCode() != 200) {
            throw new IOException(operation + " returned HTTP " + response.statusCode());
        }
        return response.body();
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }
}
