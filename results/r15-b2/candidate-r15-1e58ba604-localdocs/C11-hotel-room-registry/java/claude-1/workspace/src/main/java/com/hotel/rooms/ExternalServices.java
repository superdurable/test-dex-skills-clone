package com.hotel.rooms;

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

/** Calls the provided property management and key-card services. Both accept a caller reference. */
public class ExternalServices {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final String baseUrl;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    public ExternalServices(String baseUrl) {
        this.baseUrl = baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** Same reference returns the same number. Answers within a few seconds. */
    public String registrationNumber(String reference, String hotel, String room)
            throws IOException, InterruptedException {
        JsonNode r = post("/pms/registration-numbers", reference, hotel, room, Duration.ofSeconds(20));
        return r.path("registration_number").asText();
    }

    /** Same reference is one setup. Answers within 8 minutes. */
    public Dtos.KeyCardResult keyCardSetup(String reference, String hotel, String room)
            throws IOException, InterruptedException {
        JsonNode r = post("/key-cards/room-setups", reference, hotel, room, Duration.ofMinutes(8).plusSeconds(30));
        return new Dtos.KeyCardResult(r.path("setup_id").asText(), r.path("lock_id").asText(),
                r.path("encoder_profile").asText());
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
            // Any non-200 is retried by Dex; the references make the repeats safe.
            throw new IOException(path + " answered " + resp.statusCode() + ": " + resp.body());
        }
        return JSON.readTree(resp.body());
    }
}
