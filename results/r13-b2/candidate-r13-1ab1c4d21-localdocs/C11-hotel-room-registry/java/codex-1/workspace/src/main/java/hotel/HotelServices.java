package hotel;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

final class HotelServices implements AutoCloseable {
    private final HttpClient client = HttpClient.newBuilder()
            .connectTimeout(Duration.ofSeconds(5))
            .version(HttpClient.Version.HTTP_1_1)
            .build();
    private final String baseUrl;
    private final ObjectMapper json;

    HotelServices(String baseUrl, ObjectMapper json) {
        URI url = URI.create(baseUrl);
        if (!("http".equals(url.getScheme()) || "https".equals(url.getScheme()))
                || url.getHost() == null || url.getQuery() != null || url.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL");
        }
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.json = json;
    }

    String register(Room.Id room) {
        JsonNode result = post("/pms/registration-numbers", room, "pms-", Duration.ofSeconds(15));
        return required(result, "registration_number");
    }

    Room.KeyCardSetup setUpKeyCards(Room.Id room) {
        JsonNode result = post("/key-cards/room-setups", room, "key-cards-", Duration.ofMinutes(8).plusSeconds(15));
        return new Room.KeyCardSetup(required(result, "setup_id"), required(result, "lock_id"),
                required(result, "encoder_profile"));
    }

    private JsonNode post(String path, Room.Id room, String referencePrefix, Duration timeout) {
        try {
            byte[] body = json.writeValueAsBytes(Map.of(
                    "reference", referencePrefix + room.flowId(),
                    "hotel_code", room.hotelCode(),
                    "room_number", room.roomNumber()));
            HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(timeout)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                    .build();
            HttpResponse<byte[]> response = client.send(request, HttpResponse.BodyHandlers.ofByteArray());
            if (response.statusCode() != 200) {
                throw new IllegalStateException(path + " returned HTTP " + response.statusCode());
            }
            return json.readTree(response.body());
        } catch (IOException e) {
            throw new UncheckedIOException("Could not read response from " + path, e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted while calling " + path, e);
        }
    }

    private static String required(JsonNode result, String field) {
        JsonNode value = result == null ? null : result.get(field);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalStateException("Provider response is missing " + field);
        }
        return value.textValue();
    }

    @Override
    public void close() {
        client.close();
    }
}
