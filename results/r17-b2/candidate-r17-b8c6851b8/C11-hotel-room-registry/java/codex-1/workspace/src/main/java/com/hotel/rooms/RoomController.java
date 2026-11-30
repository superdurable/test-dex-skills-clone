package com.hotel.rooms;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.hotel.rooms.RoomModels.Change;
import com.hotel.rooms.RoomModels.Details;
import com.hotel.rooms.RoomModels.EditResult;
import com.hotel.rooms.RoomModels.Registration;
import com.hotel.rooms.RoomModels.RoomId;
import com.hotel.rooms.RoomModels.RoomState;
import com.hotel.rooms.RoomModels.Status;
import com.sun.net.httpserver.HttpExchange;
import io.superdurable.dex.AttributeMatch;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowConfig;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Map;
import java.util.Set;

final class RoomController {
    private static final System.Logger LOG = System.getLogger(RoomController.class.getName());
    private static final Set<String> REGISTRATION_FIELDS = Set.of(
            "hotelCode", "roomNumber", "status", "rateClass", "housekeepingNotes", "lastCleanedAt");
    private static final Set<String> EDIT_FIELDS = Set.of(
            "expectedRevision", "status", "rateClass", "housekeepingNotes", "lastCleanedAt");

    private final Client client;
    private final RoomFlow flow;
    private final ObjectMapper mapper;
    private final String attributeStore;

    RoomController(Client client, RoomFlow flow, ObjectMapper mapper, String attributeStore) {
        this.client = client;
        this.flow = flow;
        this.mapper = mapper;
        this.attributeStore = attributeStore;
    }

    void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            try {
                route(exchange);
            } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException invalid) {
                send(exchange, 400, Map.of("error", "invalid_request", "message", invalid.getMessage()));
            } catch (FlowNotFoundException missing) {
                send(exchange, 404, Map.of("error", "room_not_found"));
            } catch (RpcLockConflictException busy) {
                send(exchange, 409, Map.of("error", "room_busy", "message", "Refresh the room and try again."));
            } catch (DexServiceException unavailable) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed: {0}", unavailable.getCode());
                exchange.getResponseHeaders().set("Retry-After", "1");
                send(exchange, 503, Map.of("error", "dex_unavailable",
                        "message", "Try again. For edits, refresh the room first to check the current state."));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String method = exchange.getRequestMethod();
        if (path.equals("/rooms")) {
            if (method.equals("POST")) register(exchange);
            else methodNotAllowed(exchange, "POST");
            return;
        }
        String[] parts = path.split("/", -1);
        if (parts.length != 4 || !parts[1].equals("rooms")) {
            send(exchange, 404, Map.of("error", "route_not_found"));
            return;
        }
        RoomId room = new RoomId(parts[2], parts[3]);
        switch (method) {
            case "GET" -> read(exchange, room);
            case "PATCH" -> edit(exchange, room);
            default -> methodNotAllowed(exchange, "GET, PATCH");
        }
    }

    private void register(HttpExchange exchange) throws IOException {
        JsonNode json = body(exchange, REGISTRATION_FIELDS);
        RoomId room = new RoomId(text(json, "hotelCode"), text(json, "roomNumber"));
        Registration registration = new Registration(room, new Details(status(json), text(json, "rateClass"),
                text(json, "housekeepingNotes"), text(json, "lastCleanedAt")));

        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .requestId(fingerprint(registration))
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.originalRegistration, registration);
        if (!attributeStore.isBlank()) {
            options.configOverride(FlowConfig.newBuilder().attributeStoreNames(attributeStore).build());
        }
        try {
            client.startFlow(flow, room.flowId(), null, options.build());
        } catch (FlowAlreadyStartedException existing) {
            Registration original = client.getAttributes(room.flowId(), flow.originalRegistration)
                    .get(flow.originalRegistration).orElseThrow();
            if (!original.equals(registration)) {
                send(exchange, 409, Map.of("error", "registration_conflict",
                        "message", "This room was registered with different details."));
                return;
            }
        }

        try {
            awaitRevision(room, 0, Duration.ofSeconds(20));
        } catch (RequestTimeoutException | FlowNotActiveOrNotFoundException | FlowClosingException delayed) {
            // Read once to reconcile a commit racing with the timeout or closure.
        }
        RoomState state = snapshot(room);
        if (state == null) {
            exchange.getResponseHeaders().set("Retry-After", "2");
            send(exchange, 503, Map.of("error", "registration_pending",
                    "message", "Retry with the same registration details."));
            return;
        }
        exchange.getResponseHeaders().set("Location", "/rooms/" + room.hotelCode() + "/" + room.roomNumber());
        send(exchange, 200, state);
    }

    private void read(HttpExchange exchange, RoomId room) throws IOException {
        String query = exchange.getRequestURI().getQuery();
        Long after = null;
        if (query != null) {
            if (!query.matches("after=[0-9]+")) {
                throw new IllegalArgumentException("Expected a nonnegative revision in after");
            }
            after = Long.parseLong(query.substring("after=".length()));
        }

        RoomState state = snapshot(room);
        if (after != null && (state == null || state.revision() <= after)) {
            try {
                awaitRevision(room, after, Duration.ofSeconds(25));
            } catch (RequestTimeoutException elapsed) {
                // Re-read across the timeout boundary before reporting no change.
            }
            state = snapshot(room);
            if (state == null || state.revision() <= after) {
                send(exchange, 204, null);
                return;
            }
        }
        if (state == null) {
            send(exchange, 409, Map.of("error", "registration_pending", "message", "Try again shortly."));
            return;
        }
        send(exchange, 200, state);
    }

    private void edit(HttpExchange exchange, RoomId room) throws IOException {
        JsonNode json = body(exchange, EDIT_FIELDS);
        JsonNode revision = json.path("expectedRevision");
        if (!revision.isIntegralNumber() || !revision.canConvertToLong()) {
            throw new IllegalArgumentException("expectedRevision must be a positive integer");
        }
        for (String field : new String[]{"status", "rateClass", "housekeepingNotes"}) {
            if (json.has(field) && json.get(field).isNull()) {
                throw new IllegalArgumentException(field + " cannot be null");
            }
        }
        Change change = new Change(revision.longValue(), status(json), text(json, "rateClass"),
                text(json, "housekeepingNotes"), json.has("lastCleanedAt"), text(json, "lastCleanedAt"));
        RoomFlow rpc = client.newRpcStub(RoomFlow.class, room.flowId());
        EditResult result;
        try {
            result = client.invokeRPC(rpc::changeRoom, change);
        } catch (FlowNotActiveOrNotFoundException inactive) {
            snapshot(room); // Missing rooms become 404. A retained inactive room cannot accept edits.
            send(exchange, 503, Map.of("error", "room_inactive", "message", "Try again later."));
            return;
        }
        switch (result.status()) {
            case APPLIED -> send(exchange, 200, Map.of("revision", result.revision()));
            case STALE_REVISION -> send(exchange, 409, Map.of("error", "stale_revision",
                    "revision", result.revision(), "message", "Refresh the room and try again."));
            case REGISTRATION_PENDING -> send(exchange, 409, Map.of("error", "registration_pending",
                    "message", "Try again shortly."));
        }
    }

    private RoomState snapshot(RoomId room) {
        AttributeValues values = client.getAttributes(room.flowId(), flow.revision, flow.status,
                flow.rateClass, flow.notes, flow.lastCleanedAt, flow.registrationNumber, flow.keyCardSetup);
        return values.get(flow.revision).map(revision -> new RoomState(room.hotelCode(), room.roomNumber(),
                revision, Status.valueOf(values.get(flow.status).orElseThrow()), values.get(flow.rateClass).orElseThrow(),
                values.get(flow.notes).orElseThrow(), values.get(flow.lastCleanedAt).orElse(null),
                values.get(flow.registrationNumber).orElseThrow(), values.get(flow.keyCardSetup).orElse(null))).orElse(null);
    }

    private void awaitRevision(RoomId room, long revision, Duration timeout) {
        client.waitForAttributeMatch(room.flowId(), flow.revision, AttributeMatch.greaterThan(revision),
                WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
    }

    private String fingerprint(Registration registration) throws IOException {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(mapper.writeValueAsBytes(registration)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("Missing SHA-256 support", impossible);
        }
    }

    private JsonNode body(HttpExchange exchange, Set<String> fields) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(65_537);
        if (bytes.length > 65_536) throw new IllegalArgumentException("Request body exceeds 64 KiB");
        JsonNode json = mapper.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS).readTree(bytes);
        if (json == null || !json.isObject()) throw new IllegalArgumentException("Expected a JSON object");
        json.fieldNames().forEachRemaining(name -> {
            if (!fields.contains(name)) throw new IllegalArgumentException("Unknown field " + name);
        });
        return json;
    }

    private static String text(JsonNode json, String name) {
        JsonNode value = json.get(name);
        if (value == null || value.isNull()) return null;
        if (!value.isTextual()) throw new IllegalArgumentException(name + " must be a string");
        return value.textValue();
    }

    private static Status status(JsonNode json) {
        String value = text(json, "status");
        if (value == null) return null;
        try {
            return Status.valueOf(value);
        } catch (IllegalArgumentException invalid) {
            throw new IllegalArgumentException("status must be CLEAN_AND_VACANT, OCCUPIED, NEEDS_CLEANING or OUT_OF_ORDER");
        }
    }

    private void methodNotAllowed(HttpExchange exchange, String allow) throws IOException {
        exchange.getResponseHeaders().set("Allow", allow);
        send(exchange, 405, Map.of("error", "method_not_allowed"));
    }

    private void send(HttpExchange exchange, int status, Object data) throws IOException {
        if (data == null) {
            exchange.sendResponseHeaders(status, -1);
            return;
        }
        byte[] body = mapper.writeValueAsBytes(data);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }
}
