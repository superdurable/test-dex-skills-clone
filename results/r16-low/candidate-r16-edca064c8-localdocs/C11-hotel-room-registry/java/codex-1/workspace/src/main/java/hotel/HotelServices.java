package hotel;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

final class HotelServices {
    private final String baseUrl;
    private final ObjectMapper json;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    HotelServices(String baseUrl, ObjectMapper json) {
        this.baseUrl = baseUrl.replaceFirst("/+$", "");
        URI uri = URI.create(this.baseUrl);
        if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))
                || uri.getHost() == null || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.json = json;
    }

    String issueRegistrationNumber(String flowId, RoomFlow.Registration registration) {
        JsonNode response = post("/pms/registration-numbers", "pms-" + flowId,
                registration, Duration.ofSeconds(12));
        return requiredText(response, "registration_number");
    }

    RoomFlow.KeyCards setUpKeyCards(String flowId, RoomFlow.Registration registration) {
        JsonNode response = post("/key-cards/room-setups", "keys-" + flowId,
                registration, Duration.ofSeconds(495));
        return new RoomFlow.KeyCards(requiredText(response, "setup_id"),
                requiredText(response, "lock_id"), requiredText(response, "encoder_profile"));
    }

    private JsonNode post(
            String path, String reference, RoomFlow.Registration registration, Duration timeout) {
        try {
            byte[] body = json.writeValueAsBytes(Map.of(
                    "reference", reference,
                    "hotel_code", registration.hotelCode(),
                    "room_number", registration.roomNumber()));
            HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(timeout)
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body))
                    .build();
            var pending = http.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray());
            HttpResponse<byte[]> response;
            try {
                response = pending.get(timeout.toSeconds(), TimeUnit.SECONDS);
            } catch (InterruptedException failure) {
                pending.cancel(true);
                Thread.currentThread().interrupt();
                throw new IllegalStateException(path + " interrupted", failure);
            } catch (TimeoutException failure) {
                pending.cancel(true);
                throw new IllegalStateException(path + " timed out", failure);
            }
            if (response.statusCode() != 200) {
                throw new IllegalStateException(path + " returned HTTP " + response.statusCode());
            }
            return json.readTree(response.body());
        } catch (IOException | ExecutionException failure) {
            throw new IllegalStateException(path + " failed", failure);
        }
    }

    private static String requiredText(JsonNode response, String field) {
        JsonNode value = response == null ? null : response.get(field);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalStateException("Provider response has no valid " + field);
        }
        return value.textValue();
    }
}
