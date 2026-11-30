package hotel;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import hotel.RoomFlow.Details;
import hotel.RoomFlow.Edit;
import hotel.RoomFlow.Registration;
import hotel.RoomFlow.Room;
import hotel.RoomFlow.Status;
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
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

final class RoomController implements HttpHandler {
    private static final System.Logger LOG = System.getLogger(RoomController.class.getName());
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9][A-Za-z0-9_-]{0,63}");
    private static final Set<String> DETAILS_FIELDS =
            Set.of("status", "rate_class", "housekeeping_notes", "last_cleaned_at");
    private static final int MAX_BODY_BYTES = 32 * 1024;
    private static final WaitForAttributeOptions REGISTER_WAIT = waitOptions(25);
    private static final WaitForAttributeOptions CHANGE_WAIT = waitOptions(25);

    private final Client client;
    private final RoomFlow flow;
    private final FlowConfig flowConfig;
    private final ObjectMapper json;

    RoomController(Client client, RoomFlow flow, String attributeStore, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.flowConfig = "off".equals(attributeStore)
                ? FlowConfig.newBuilder().build()
                : FlowConfig.newBuilder().attributeStoreNames(attributeStore).build();
        this.json = json;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (ApiError failure) {
                send(exchange, failure.status, Map.of("error", failure.getMessage()));
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                send(exchange, 404, Map.of("error", "Room not found or inactive"));
            } catch (RpcLockConflictException conflict) {
                send(exchange, 409, Map.of("error", "Room is busy. Refresh and try again."));
            } catch (DexServiceException failure) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed with " + failure.getCode()
                        + " / " + failure.getSubStatus());
                send(exchange, 503, Map.of("error", "Room service temporarily unavailable. Refresh and try again."));
            } catch (RuntimeException failure) {
                LOG.log(System.Logger.Level.ERROR, "Room request failed", failure);
                send(exchange, 500, Map.of("error", "Room request failed"));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String[] path = exchange.getRequestURI().getPath().split("/", -1);
        boolean projection = path.length == 5 && "projection".equals(path[4]);
        if (!(path.length == 4 || projection) || !"rooms".equals(path[1])) {
            throw new ApiError(404, "Route not found");
        }
        String hotelCode = path[2];
        String roomNumber = path[3];
        if (!ID.matcher(hotelCode).matches() || !ID.matcher(roomNumber).matches()) {
            throw new ApiError(400, "Invalid hotel code or room number");
        }

        String flowId = "room-" + hotelCode + "." + roomNumber;
        String method = exchange.getRequestMethod();
        if (projection) {
            if (!"POST".equals(method)) {
                exchange.getResponseHeaders().set("Allow", "POST");
                throw new ApiError(405, "Method not allowed");
            }
            republish(exchange, flowId);
            return;
        }

        switch (method) {
            case "POST" -> register(exchange, flowId, hotelCode, roomNumber);
            case "PATCH" -> edit(exchange, flowId);
            case "GET" -> read(exchange, flowId);
            default -> {
                exchange.getResponseHeaders().set("Allow", "GET, POST, PATCH");
                throw new ApiError(405, "Method not allowed");
            }
        }
    }

    private void register(HttpExchange exchange, String flowId, String hotel, String number)
            throws IOException {
        JsonNode body = readBody(exchange, false);
        Registration requested = new Registration(hotel, number, new Details(
                status(body), text(body, "rate_class", false),
                text(body, "housekeeping_notes", true), lastCleanedAt(body)));
        try {
            client.startFlow(flow, flowId, requested, StartFlowOptions.newBuilder()
                    .requestId(flowId)
                    .ignoreAlreadyStarted(true)
                    .idReusePolicy(IdReusePolicy.DISALLOW)
                    .configOverride(flowConfig)
                    .addAttribute(flow.originalRegistration, requested)
                    .build());
        } catch (FlowAlreadyStartedException existing) {
            // Another request already owns the ID. Compare against its committed registration.
        }

        AttributeValues values = client.getAttributes(flowId, flow.originalRegistration, flow.roomState);
        if (!values.get(flow.originalRegistration).filter(requested::equals).isPresent()) {
            throw new ApiError(409, "Room was registered with different original details");
        }
        Room room = values.get(flow.roomState).orElse(null);
        if (room == null) {
            awaitRevision(flowId, 0, REGISTER_WAIT);
            room = currentRoom(flowId);
        }
        if (room == null) {
            exchange.getResponseHeaders().set("Retry-After", "2");
            throw new ApiError(503, "Registration is still pending. Retry with the same details.");
        }
        send(exchange, 200, room);
    }

    private void edit(HttpExchange exchange, String flowId) throws IOException {
        JsonNode body = readBody(exchange, true);
        JsonNode expected = body.get("expected_revision");
        if (expected == null || !expected.isIntegralNumber()
                || !expected.canConvertToLong() || expected.longValue() < 1) {
            throw new ApiError(400, "expected_revision must be a positive integer");
        }
        if (body.size() < 2) {
            throw new ApiError(400, "Provide at least one room field to edit");
        }
        Edit edit = new Edit(expected.longValue(),
                body.has("status") ? status(body) : null,
                body.has("rate_class") ? text(body, "rate_class", false) : null,
                body.has("housekeeping_notes") ? text(body, "housekeeping_notes", true) : null,
                body.has("last_cleaned_at"), lastCleanedAt(body));
        RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
        RoomFlow.EditReply result = client.invokeRPC(stub::editRoom, edit);
        switch (result.outcome()) {
            case APPLIED -> send(exchange, 200, result.room());
            case REVISION_CONFLICT -> send(exchange, 409, Map.of(
                    "error", "Room changed. Refresh and try again.", "room", result.room()));
            case REGISTRATION_PENDING -> throw new ApiError(409, "Registration is still pending. Try again.");
        }
    }

    private void read(HttpExchange exchange, String flowId) throws IOException {
        String query = exchange.getRequestURI().getRawQuery();
        if (query == null) {
            Room current = currentRoom(flowId);
            if (current == null) {
                send(exchange, 202, Map.of("registration", "pending"));
            } else {
                send(exchange, 200, current);
            }
            return;
        }
        if (!query.matches("after_revision=[0-9]{1,19}")) {
            throw new ApiError(400, "Expected after_revision with a nonnegative integer");
        }
        long revision;
        try {
            revision = Long.parseLong(query.substring("after_revision=".length()));
        } catch (NumberFormatException invalid) {
            throw new ApiError(400, "after_revision is out of range");
        }
        awaitRevision(flowId, revision, CHANGE_WAIT);
        Room latest = currentRoom(flowId);
        if (latest != null && latest.revision() > revision) {
            send(exchange, 200, latest);
        } else {
            send(exchange, 204, null);
        }
    }

    private void republish(HttpExchange exchange, String flowId) throws IOException {
        RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
        if (!client.invokeRPC(stub::republishRoom)) {
            throw new ApiError(409, "Registration is still pending. Try again.");
        }
        send(exchange, 202, Map.of("projection", "scheduled"));
    }

    private Room currentRoom(String flowId) {
        return client.getAttributes(flowId, flow.roomState).get(flow.roomState).orElse(null);
    }

    private void awaitRevision(String flowId, long revision, WaitForAttributeOptions options) {
        try {
            client.waitForAttributeMatch(flowId, flow.roomRevision, AttributeMatch.greaterThan(revision), options);
        } catch (RequestTimeoutException elapsed) {
            // The caller re-reads the committed snapshot, including a commit racing the timeout.
        }
    }

    private static WaitForAttributeOptions waitOptions(long seconds) {
        return WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(seconds)).build();
    }

    private JsonNode readBody(HttpExchange exchange, boolean editing) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (bytes.length > MAX_BODY_BYTES) {
            throw new ApiError(413, "Room request exceeds 32 KiB");
        }
        JsonNode body;
        try {
            body = json.readTree(bytes);
        } catch (JsonProcessingException invalid) {
            throw new ApiError(400, "Invalid JSON");
        }
        if (body == null || !body.isObject()) {
            throw new ApiError(400, "Expected a JSON object");
        }
        var fields = body.fieldNames();
        while (fields.hasNext()) {
            String field = fields.next();
            if (!DETAILS_FIELDS.contains(field) && !(editing && "expected_revision".equals(field))) {
                throw new ApiError(400, "Unknown room field");
            }
        }
        return body;
    }

    private static String text(JsonNode body, String field, boolean allowBlank) {
        JsonNode value = body.get(field);
        if (value == null || !value.isTextual() || (!allowBlank && value.textValue().isBlank())) {
            throw new ApiError(400, "Invalid or missing " + field);
        }
        String text = value.textValue();
        if (text.indexOf('\0') >= 0) {
            throw new ApiError(400, field + " cannot contain a NUL character");
        }
        return text;
    }

    private static Status status(JsonNode body) {
        String value = text(body, "status", false);
        try {
            return Status.valueOf(value);
        } catch (IllegalArgumentException invalid) {
            throw new ApiError(400, "Invalid room status");
        }
    }

    private static String lastCleanedAt(JsonNode body) {
        if (!body.hasNonNull("last_cleaned_at")) {
            return null;
        }
        try {
            return Instant.parse(text(body, "last_cleaned_at", false)).toString();
        } catch (DateTimeParseException invalid) {
            throw new ApiError(400, "last_cleaned_at must be an ISO-8601 timestamp or null");
        }
    }

    private void send(HttpExchange exchange, int status, Object body) throws IOException {
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        if (body == null) {
            exchange.sendResponseHeaders(status, -1);
            return;
        }
        byte[] encoded = json.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, encoded.length);
        exchange.getResponseBody().write(encoded);
    }

    private static final class ApiError extends RuntimeException {
        private final int status;

        private ApiError(int status, String message) {
            super(message);
            this.status = status;
        }
    }
}
