package hotel;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/** HTTP client for the provided property-management and key-card services (DEX_TEST_SERVICES_URL). */
public class Services {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    public Services(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    public static Services fromEnv() {
        String url = System.getenv("DEX_TEST_SERVICES_URL");
        if (url == null || url.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        return new Services(url);
    }

    /** PMS answers within seconds; the same reference always returns the same number. */
    public String registrationNumber(String reference, String hotel, String room) throws IOException, InterruptedException {
        JsonNode r = post("/pms/registration-numbers", reference, hotel, room, Duration.ofSeconds(30));
        return r.path("registration_number").asText();
    }

    /** Key-card setup answers within 8 minutes; the same reference is one setup. */
    public RoomFlow.KeyCardResult keyCardSetup(String reference, String hotel, String room) throws IOException, InterruptedException {
        JsonNode r = post("/key-cards/room-setups", reference, hotel, room, Duration.ofMinutes(9));
        return new RoomFlow.KeyCardResult(
                r.path("setup_id").asText(), r.path("lock_id").asText(), r.path("encoder_profile").asText());
    }

    private JsonNode post(String path, String reference, String hotel, String room, Duration timeout)
            throws IOException, InterruptedException {
        Map<String, String> body = new LinkedHashMap<>();
        body.put("reference", reference);
        body.put("hotel_code", hotel);
        body.put("room_number", room);
        HttpRequest req = HttpRequest.newBuilder(URI.create(baseUrl + path))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                .build();
        HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
            throw new IOException(path + " answered " + resp.statusCode() + ": " + resp.body());
        }
        return JSON.readTree(resp.body());
    }
}
