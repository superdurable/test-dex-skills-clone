package library.migration;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.core.JsonProcessingException;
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
    static final Duration READ_TIMEOUT = Duration.ofSeconds(75);
    static final Duration WRITE_TIMEOUT = Duration.ofSeconds(10);

    private final String baseUrl;
    private final ObjectMapper json = new ObjectMapper();
    private final HttpClient http = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(10))
            .build();

    CatalogServices(String url) {
        URI base = URI.create(url);
        if (base.getHost() == null || base.getRawQuery() != null || base.getRawFragment() != null
                || !(base.getScheme().equalsIgnoreCase("http") || base.getScheme().equalsIgnoreCase("https"))) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
        }
        baseUrl = url.replaceFirst("/+$", "");
    }

    ExportPage fetchPage(String branch, String cursor) throws IOException, InterruptedException {
        String path = "/old-catalog/branches/" + encode(branch) + "/export";
        if (cursor != null) {
            path += "?cursor=" + encode(cursor);
        }
        var request = request(path, READ_TIMEOUT).GET().build();
        ExportPage page = json.readValue(send(request, "Export"), ExportPage.class);
        if (page == null || !branch.equals(page.branchId()) || page.records() == null
                || page.records().size() > PAGE_SIZE
                || (page.nextCursor() != null && (page.records().size() != PAGE_SIZE
                        || page.nextCursor().isEmpty() || page.nextCursor().equals(cursor)))) {
            throw new RejectedRequest("Export returned invalid page metadata");
        }
        for (ExportRecord record : page.records()) {
            if (record == null || record.recordNumber() == null || record.title() == null) {
                throw new RejectedRequest("Export returned a record without a record number or title");
            }
        }
        return page;
    }

    void writeRecord(String branch, ExportRecord record) throws IOException, InterruptedException {
        var body = new CatalogWrite(record.recordNumber(), branch, record.title(), record.refersToRecordNumber());
        var request = request("/new-catalog/records", WRITE_TIMEOUT)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)))
                .build();
        try {
            var result = json.readTree(send(request, "Catalog write"));
            if (result == null) {
                throw new IOException("Catalog write returned an empty response");
            }
            var number = result.path("record_number");
            if (!number.isIntegralNumber() || !number.canConvertToLong()
                    || number.longValue() != record.recordNumber()) {
                throw new IOException("Catalog write response did not confirm record " + record.recordNumber());
            }
        } catch (JsonProcessingException malformedResponse) {
            throw new IOException("Catalog write response was invalid JSON", malformedResponse);
        }
    }

    private HttpRequest.Builder request(String path, Duration timeout) {
        return HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(timeout)
                .header("Accept", "application/json");
    }

    private String send(HttpRequest request, String operation) throws IOException, InterruptedException {
        var response = http.send(request, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
        int status = response.statusCode();
        if (status == 200) {
            return response.body();
        }
        String message = operation + " returned HTTP " + status;
        if (status == 408 || status == 429 || status >= 500) {
            throw new IOException(message);
        }
        throw new RejectedRequest(message);
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    @JsonIgnoreProperties(ignoreUnknown = true)
    record ExportPage(@JsonProperty("branch_id") String branchId,
                      @JsonProperty(value = "next_cursor", required = true) String nextCursor,
                      List<ExportRecord> records) {}

    @JsonIgnoreProperties(ignoreUnknown = true)
    record ExportRecord(@JsonProperty("record_number") Long recordNumber,
                        String title,
                        @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    record CatalogWrite(@JsonProperty("record_number") long recordNumber,
                        @JsonProperty("branch_id") String branchId,
                        String title,
                        @JsonProperty("refers_to_record_number") Long refersToRecordNumber) {}

    static final class RejectedRequest extends IOException {
        RejectedRequest(String message) {
            super(message);
        }
    }
}
