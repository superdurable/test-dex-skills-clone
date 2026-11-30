package hotel.rooms;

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

final class RoomServices implements AutoCloseable {
    private static final Duration PMS_TIMEOUT = Duration.ofSeconds(15);
    private static final Duration KEY_CARD_TIMEOUT = Duration.ofMinutes(8).plusSeconds(30);

    private final URI base;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    RoomServices(String baseUrl, ObjectMapper json) {
        this.base = URI.create(baseUrl.replaceAll("/+$", ""));
        this.json = json;
    }

    String registrationNumber(Room.Identity room) {
        JsonNode response = post("/pms/registration-numbers", room, "pms-", PMS_TIMEOUT);
        return field(response, "registration_number");
    }

    Room.KeyCardSetup setUpKeyCards(Room.Identity room) {
        JsonNode response = post("/key-cards/room-setups", room, "keys-", KEY_CARD_TIMEOUT);
        return new Room.KeyCardSetup(field(response, "setup_id"), field(response, "lock_id"),
                field(response, "encoder_profile"));
    }

    private JsonNode post(String path, Room.Identity room, String prefix, Duration timeout) {
        try {
            return send(path, room, prefix, timeout);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Provider call interrupted", interrupted);
        }
    }

    private JsonNode send(String path, Room.Identity room, String prefix, Duration timeout)
            throws IOException, InterruptedException {
        String body = json.writeValueAsString(Map.of(
                "reference", prefix + room.flowId(),
                "hotel_code", room.hotelCode(),
                "room_number", room.roomNumber()));
        HttpRequest request = HttpRequest.newBuilder(URI.create(base + path))
                .timeout(timeout)
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(body))
                .build();
        HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) {
            throw new IOException(path + " returned HTTP " + response.statusCode());
        }
        return json.readTree(response.body());
    }

    private static String field(JsonNode response, String name) {
        JsonNode value = response == null ? null : response.get(name);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalStateException("Provider response is missing " + name);
        }
        return value.textValue();
    }

    @Override
    public void close() {
        http.close();
    }
}
