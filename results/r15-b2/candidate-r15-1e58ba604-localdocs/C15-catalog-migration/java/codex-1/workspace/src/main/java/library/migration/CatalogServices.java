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
    static final int PAGE_SIZE = 500;
    static final ObjectMapper JSON = new ObjectMapper();

    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    CatalogServices(String baseUrl) {
        URI uri = URI.create(baseUrl);
        if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.baseUrl = baseUrl.replaceAll("/+$", "");
    }

    Page exportPage(String branch, String cursor) throws IOException, InterruptedException {
        String url = baseUrl + "/old-catalog/branches/" + encode(branch) + "/export";
        if (cursor != null) {
            url += "?cursor=" + encode(cursor);
        }
        var request = HttpRequest.newBuilder(URI.create(url))
                .timeout(Duration.ofSeconds(75))
                .header("Accept", "application/json")
                .GET()
                .build();
        Page page = JSON.readValue(send(request, "Export page"), Page.class);
        if (!branch.equals(page.branchId()) || page.records() == null
                || page.records().size() > PAGE_SIZE
                || (cursor != null && cursor.equals(page.nextCursor()))) {
            throw new PermanentFailure("Export returned an invalid page for branch " + branch);
        }
        for (CatalogRecord record : page.records()) {
            if (record == null || record.recordNumber() == null || record.title() == null) {
                throw new PermanentFailure("Export returned a record without a record number or title");
            }
        }
        return page;
    }

    void writeRecord(String branch, CatalogRecord record) throws IOException, InterruptedException {
        var body = JSON.createObjectNode()
                .put("branch_id", branch)
                .put("record_number", record.recordNumber())
                .put("title", record.title());
        if (record.refersToRecordNumber() == null) {
            body.putNull("refers_to_record_number");
        } else {
            body.put("refers_to_record_number", record.refersToRecordNumber());
        }
        var request = HttpRequest.newBuilder(URI.create(baseUrl + "/new-catalog/records"))
                .timeout(Duration.ofSeconds(10))
                .header("Content-Type", "application/json")
                .header("Accept", "application/json")
                .POST(HttpRequest.BodyPublishers.ofByteArray(JSON.writeValueAsBytes(body)))
                .build();
        var receipt = JSON.readTree(send(request, "Write record " + record.recordNumber()));
        var number = receipt.path("record_number");
        if (!number.isIntegralNumber() || !number.canConvertToLong()
                || number.longValue() != record.recordNumber()) {
            throw new IOException("Catalog returned an invalid receipt for record " + record.recordNumber());
        }
    }

    private byte[] send(HttpRequest request, String operation) throws IOException, InterruptedException {
        var response = http.send(request, HttpResponse.BodyHandlers.ofByteArray());
        int status = response.statusCode();
        if (status == 200) {
            return response.body();
        }
        String message = operation + " returned HTTP " + status;
        if (status >= 400 && status < 500 && status != 408 && status != 425 && status != 429) {
            throw new PermanentFailure(message);
        }
        throw new IOException(message);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    record Page(@JsonProperty("branch_id") String branchId,
                @JsonProperty("next_cursor") String nextCursor,
                List<CatalogRecord> records) {}

    record CatalogRecord(@JsonProperty("record_number") Long recordNumber,
                         String title,
                         @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    static final class PermanentFailure extends RuntimeException {
        PermanentFailure(String message) {
            super(message);
        }
    }
}
