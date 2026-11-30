package hotel.rooms;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import io.superdurable.dex.AttributeMatch;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowConfig;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Map;

final class RoomController implements HttpHandler {
    private static final int MAX_REQUEST_BYTES = 128 * 1024;
    private static final Duration WAIT = Duration.ofSeconds(25);
    private static final System.Logger LOG = System.getLogger(RoomController.class.getName());

    private final Client client;
    private final RoomFlow flow;
    private final ObjectMapper json;
    private final FlowConfig config;

    RoomController(Client client, RoomFlow flow, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.json = json;
        this.config = FlowConfig.newBuilder().attributeStoreNames("rooms").build();
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                dispatch(exchange);
            } catch (JsonProcessingException invalid) {
                error(exchange, 400, "Invalid room request or JSON");
            } catch (IllegalArgumentException invalid) {
                error(exchange, 400, invalid.getMessage());
            } catch (RpcLockConflictException conflict) {
                error(exchange, 409, "Room is busy. Refresh and try again.");
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                error(exchange, 404, "Room is unavailable or does not exist");
            } catch (FlowClosingException closing) {
                error(exchange, 503, "Room is temporarily unavailable");
            } catch (DexServiceException failure) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed: {0}/{1}",
                        failure.getCode(), failure.getSubStatus());
                error(exchange, 503, "Dex request outcome could not be confirmed. Refresh the room before retrying.");
            }
        }
    }

    private void dispatch(HttpExchange exchange) throws IOException {
        String[] parts = exchange.getRequestURI().getPath().split("/", -1);
        if (parts.length != 4 || !"rooms".equals(parts[1])) {
            error(exchange, 404, "Use /rooms/{hotelCode}/{roomNumber}");
            return;
        }
        Room.Identity identity = new Room.Identity(parts[2], parts[3]);
        String flowId = identity.flowId();
        switch (exchange.getRequestMethod()) {
            case "POST" -> register(exchange, new Room.Registration(identity, read(exchange, Room.Details.class)));
            case "PUT" -> update(exchange, flowId, read(exchange, Room.Change.class));
            case "GET" -> get(exchange, flowId);
            default -> {
                exchange.getResponseHeaders().set("Allow", "POST, PUT, GET");
                error(exchange, 405, "Method not allowed");
            }
        }
    }

    private void register(HttpExchange exchange, Room.Registration request) throws IOException {
        String flowId = request.identity().flowId();
        StartFlowOptions options = StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId(registrationRequestId(request))
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.originalRegistration, request)
                .configOverride(config)
                .build();
        try {
            client.startFlow(flow, flowId, request, options);
        } catch (FlowAlreadyStartedException existing) {
            AttributeValues values = client.getAttributes(flowId, flow.originalRegistration, flow.roomState);
            if (!request.equals(values.get(flow.originalRegistration).orElse(null))) {
                error(exchange, 409, "This room was registered with different details");
                return;
            }
            Room current = values.get(flow.roomState).orElse(null);
            if (current != null) {
                respond(exchange, 200, current);
                return;
            }
        }
        try {
            waitForRevision(flowId, 0);
        } catch (RequestTimeoutException | LongPollTimeoutException pending) {
            exchange.getResponseHeaders().set("Retry-After", "2");
            error(exchange, 503, "Registration has not finished. Retry with the same details.");
            return;
        }
        respond(exchange, 200, currentRoom(flowId));
    }

    private void update(HttpExchange exchange, String flowId, Room.Change request) throws IOException {
        RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
        RoomFlow.UpdateResult result = client.invokeRPC(stub::updateRoom, request);
        switch (result.status()) {
            case APPLIED -> respond(exchange, 200, result.room());
            case REGISTERING -> error(exchange, 409, "Registration is pending. Try again.");
            case STALE -> respond(exchange, 409, Map.of(
                    "error", "Room changed. Review the latest room and try again.",
                    "room", result.room()));
        }
    }

    private void get(HttpExchange exchange, String flowId) throws IOException {
        String query = exchange.getRequestURI().getRawQuery();
        if (query != null) {
            if (!query.matches("after=[0-9]{1,19}")) {
                throw new IllegalArgumentException("Use a nonnegative revision in ?after=<revision>");
            }
            long after = Long.parseLong(query.substring("after=".length()));
            try {
                waitForRevision(flowId, after);
            } catch (RequestTimeoutException | LongPollTimeoutException unchanged) {
                // Read once at the timeout boundary in case a commit raced the response.
                Room current = currentRoom(flowId);
                if (current != null && current.revision() > after) {
                    respond(exchange, 200, current);
                } else {
                    exchange.getResponseHeaders().set("Cache-Control", "no-store");
                    exchange.sendResponseHeaders(204, -1);
                }
                return;
            }
        }
        Room current = currentRoom(flowId);
        if (current == null) {
            error(exchange, 409, "Registration is pending. Try again.");
        } else {
            respond(exchange, 200, current);
        }
    }

    private Room currentRoom(String flowId) {
        return client.getAttributes(flowId, flow.roomState).get(flow.roomState).orElse(null);
    }

    private void waitForRevision(String flowId, long after) {
        client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(after),
                WaitForAttributeOptions.newBuilder().requestTimeout(WAIT).build());
    }

    private String registrationRequestId(Room.Registration request) throws JsonProcessingException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(request));
            return "register-" + HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private <T> T read(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] payload = exchange.getRequestBody().readNBytes(MAX_REQUEST_BYTES + 1);
        if (payload.length > MAX_REQUEST_BYTES) {
            throw new IllegalArgumentException("Request is too large");
        }
        T value = json.readValue(payload, type);
        if (value == null) {
            throw new IllegalArgumentException("A JSON object is required");
        }
        return value;
    }

    private void error(HttpExchange exchange, int status, String message) throws IOException {
        respond(exchange, status, Map.of("error", message));
    }

    private void respond(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] body = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }
}
