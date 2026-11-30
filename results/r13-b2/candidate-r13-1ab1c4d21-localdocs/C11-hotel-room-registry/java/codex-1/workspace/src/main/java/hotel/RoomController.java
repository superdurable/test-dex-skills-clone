package hotel;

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
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.io.IOException;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HashMap;
import java.util.Map;

final class RoomController implements HttpHandler {
    private static final int MAX_REQUEST_BYTES = 128 * 1024;
    private static final System.Logger LOG = System.getLogger(RoomController.class.getName());
    private static final WaitForAttributeOptions REGISTER_WAIT = WaitForAttributeOptions.newBuilder()
            .requestTimeout(Duration.ofSeconds(25)).build();
    private static final WaitForAttributeOptions CHANGE_WAIT = WaitForAttributeOptions.newBuilder()
            .requestTimeout(Duration.ofSeconds(25)).build();

    private final Client client;
    private final RoomFlow flow;
    private final ObjectMapper json;
    private final boolean projection;

    RoomController(Client client, RoomFlow flow, ObjectMapper json, boolean projection) {
        this.client = client;
        this.flow = flow;
        this.json = json;
        this.projection = projection;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                String path = exchange.getRequestURI().getPath();
                String method = exchange.getRequestMethod();
                if (path.equals("/rooms") && method.equals("POST")) {
                    register(exchange);
                } else if (path.equals("/rooms") && method.equals("GET")) {
                    get(exchange);
                } else if (path.equals("/rooms") && method.equals("PATCH")) {
                    edit(exchange);
                } else if (path.equals("/rooms/changes") && method.equals("GET")) {
                    changes(exchange);
                } else if (path.equals("/rooms") || path.equals("/rooms/changes")) {
                    exchange.getResponseHeaders().set("Allow", path.equals("/rooms") ? "GET, POST, PATCH" : "GET");
                    error(exchange, 405, "METHOD_NOT_ALLOWED", "Method is unavailable for this endpoint");
                } else {
                    error(exchange, 404, "NOT_FOUND", "Unknown endpoint");
                }
            } catch (JsonProcessingException | IllegalArgumentException invalid) {
                error(exchange, 400, "INVALID_REQUEST", invalid.getMessage());
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                error(exchange, 404, "ROOM_UNAVAILABLE", "No active room is available with this identity");
            } catch (RpcLockConflictException busy) {
                error(exchange, 409, "ROOM_BUSY", "The room is being changed. Refresh it and try again.");
            } catch (DexServiceException unavailable) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed", unavailable);
                error(exchange, 503, "DEX_UNAVAILABLE", "Try again. Refresh the room before retrying an edit.");
            }
        }
    }

    private void register(HttpExchange exchange) throws IOException {
        Room.Register request = read(exchange, Room.Register.class);
        String flowId = request.identity().flowId();
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.registration, request);
        if (projection) {
            options.configOverride(FlowConfig.newBuilder().attributeStoreNames("rooms").build());
        }
        boolean created = true;
        try {
            client.startFlow(flow, flowId, request, options.build());
        } catch (FlowAlreadyStartedException duplicate) {
            created = false;
            AttributeValues existing = client.getAttributes(flowId, flow.registration, flow.state);
            if (!request.equals(existing.get(flow.registration).orElse(null))) {
                error(exchange, 409, "REGISTRATION_CONFLICT", "This room was registered with different details");
                return;
            }
            Room current = existing.get(flow.state).orElse(null);
            if (current != null) {
                send(exchange, 200, current);
                return;
            }
        }
        try {
            client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(0L), REGISTER_WAIT);
        } catch (RequestTimeoutException pending) {
            error(exchange, 503, "REGISTRATION_PENDING", "Registration is in progress. Retry with the same details.");
            return;
        }
        send(exchange, created ? 201 : 200, committedRoom(flowId));
    }

    private void get(HttpExchange exchange) throws IOException {
        String flowId = identity(query(exchange.getRequestURI())).flowId();
        Room room = client.getAttributes(flowId, flow.state).get(flow.state).orElse(null);
        if (room == null) {
            error(exchange, 409, "REGISTRATION_PENDING", "The PMS registration number is pending. Try again.");
            return;
        }
        send(exchange, 200, room);
    }

    private void edit(HttpExchange exchange) throws IOException {
        String flowId = identity(query(exchange.getRequestURI())).flowId();
        Room.Edit edit = read(exchange, Room.Edit.class);
        RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
        RoomFlow.EditResult result = client.invokeRPC(stub::editRoom, edit);
        switch (result.outcome()) {
            case APPLIED -> send(exchange, 200, result.room());
            case VERSION_CONFLICT -> send(exchange, 409, Map.of(
                    "code", "VERSION_CONFLICT", "error", "The room changed. Review the current room and try again.",
                    "room", result.room()));
            case REGISTRATION_PENDING ->
                error(exchange, 409, "REGISTRATION_PENDING", "The PMS registration number is pending. Try again.");
        }
    }

    private void changes(HttpExchange exchange) throws IOException {
        Map<String, String> query = query(exchange.getRequestURI());
        String flowId = identity(query).flowId();
        long after = Long.parseLong(query.getOrDefault("after", "0"));
        if (after < 0) {
            throw new IllegalArgumentException("after must be a nonnegative revision");
        }
        try {
            client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(after), CHANGE_WAIT);
        } catch (RequestTimeoutException unchanged) {
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(204, -1);
            return;
        }
        send(exchange, 200, committedRoom(flowId));
    }

    private Room committedRoom(String flowId) {
        return client.getAttributes(flowId, flow.state).get(flow.state)
                .orElseThrow(() -> new IllegalStateException("Room revision exists without a room record"));
    }

    private <T> T read(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] input = exchange.getRequestBody().readNBytes(MAX_REQUEST_BYTES + 1);
        if (input.length > MAX_REQUEST_BYTES) {
            throw new IllegalArgumentException("Request body exceeds 128 KiB");
        }
        T value = json.readValue(input, type);
        if (value == null) {
            throw new IllegalArgumentException("A JSON object is required");
        }
        return value;
    }

    private static Room.Id identity(Map<String, String> query) {
        return new Room.Id(query.get("hotelCode"), query.get("roomNumber"));
    }

    private static Map<String, String> query(URI uri) {
        Map<String, String> parameters = new HashMap<>();
        if (uri.getRawQuery() == null) {
            return parameters;
        }
        for (String pair : uri.getRawQuery().split("&")) {
            String[] parts = pair.split("=", 2);
            String name = URLDecoder.decode(parts[0], StandardCharsets.UTF_8);
            String value = parts.length == 2 ? URLDecoder.decode(parts[1], StandardCharsets.UTF_8) : "";
            if (parameters.putIfAbsent(name, value) != null) {
                throw new IllegalArgumentException("Repeated query parameter " + name);
            }
        }
        return parameters;
    }

    private void error(HttpExchange exchange, int status, String code, String message) throws IOException {
        send(exchange, status, Map.of("code", code, "error", message));
    }

    private void send(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] body = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }
}
