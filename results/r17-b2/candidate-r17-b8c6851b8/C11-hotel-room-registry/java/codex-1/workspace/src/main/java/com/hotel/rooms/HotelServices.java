package com.hotel.rooms;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hotel.rooms.RoomModels.KeyCardSetup;
import com.hotel.rooms.RoomModels.RoomId;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

final class HotelServices {
    private static final Duration PMS_TIMEOUT = Duration.ofSeconds(12);
    private static final Duration KEY_CARD_TIMEOUT = Duration.ofMinutes(8).plusSeconds(20);

    private final String baseUrl;
    private final ObjectMapper mapper;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    HotelServices(String baseUrl, ObjectMapper mapper) {
        URI uri = URI.create(baseUrl);
        if (!("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) || uri.getHost() == null
                || uri.getQuery() != null || uri.getFragment() != null) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be an HTTP base URL");
        }
        this.baseUrl = baseUrl.replaceAll("/+$", "");
        this.mapper = mapper;
    }

    String registrationNumber(RoomId room) {
        JsonNode response = post("/pms/registration-numbers", "pms:" + room.flowId(), room, PMS_TIMEOUT);
        return requiredText(response, "registration_number");
    }

    KeyCardSetup setupKeyCards(RoomId room) {
        JsonNode response = post("/key-cards/room-setups", "key-cards:" + room.flowId(), room, KEY_CARD_TIMEOUT);
        return new KeyCardSetup(requiredText(response, "setup_id"), requiredText(response, "lock_id"),
                requiredText(response, "encoder_profile"));
    }

    private JsonNode post(String path, String reference, RoomId room, Duration timeout) {
        try {
            String body = mapper.writeValueAsString(Map.of(
                    "reference", reference, "hotel_code", room.hotelCode(), "room_number", room.roomNumber()));
            HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(timeout)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build();
            HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                throw new IllegalStateException(path + " returned HTTP " + response.statusCode());
            }
            return mapper.readTree(response.body());
        } catch (IOException failure) {
            throw new IllegalStateException(path + " request failed", failure);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(path + " request interrupted", interrupted);
        }
    }

    private static String requiredText(JsonNode object, String field) {
        JsonNode value = object == null ? null : object.get(field);
        if (value == null || !value.isTextual() || value.textValue().isBlank()) {
            throw new IllegalStateException("Provider response is missing " + field);
        }
        return value.textValue();
    }
}
