package agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

final class VisaController {
    private static final int BODY_LIMIT = 128 * 1024;
    private static final WaitForAttributeOptions WATCH_WAIT = WaitForAttributeOptions.newBuilder()
            .requestTimeout(Duration.ofSeconds(10)).build();

    public record Pickup(String slot) {}

    private final Client client;
    private final VisaFlow flow;
    private final ObjectMapper json;

    VisaController(Client client, VisaFlow flow, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.json = json;
    }

    void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                dispatch(exchange);
            } catch (FlowNotFoundException missing) {
                error(exchange, 404, "Application not found");
            } catch (FlowAlreadyStartedException duplicate) {
                error(exchange, 409, "Application number already exists with a different request");
            } catch (IllegalArgumentException invalid) {
                error(exchange, 400, invalid.getMessage());
            } catch (DexServiceException failure) {
                System.err.println("Dex request failed: " + failure.getCode());
                if (exchange.getResponseCode() == -1) {
                    error(exchange, 503, "Application service temporarily unavailable");
                }
            }
        }
    }

    private void dispatch(HttpExchange exchange) throws IOException {
        String method = exchange.getRequestMethod();
        String[] path = exchange.getRequestURI().getRawPath().split("/", -1);
        if (path.length < 2 || !path[1].equals("applications")) {
            error(exchange, 404, "Unknown endpoint");
            return;
        }
        if (path.length == 2) {
            if (!method.equals("POST")) {
                methodNotAllowed(exchange, "POST");
                return;
            }
            start(exchange);
            return;
        }

        String number = required(URLDecoder.decode(path[2].replace("+", "%2B"), StandardCharsets.UTF_8),
                "application number", 200);
        String flowId = flowId(number);
        if (path.length == 3) {
            if (method.equals("GET")) {
                respond(exchange, 200, readState(flowId));
            } else {
                methodNotAllowed(exchange, "GET");
            }
        } else if (path.length == 4 && path[3].equals("updates")) {
            if (method.equals("GET")) {
                watch(exchange, flowId);
            } else {
                methodNotAllowed(exchange, "GET");
            }
        } else if (path.length == 4 && path[3].equals("pickup")) {
            if (method.equals("POST")) {
                choosePickup(exchange, flowId);
            } else {
                methodNotAllowed(exchange, "POST");
            }
        } else {
            error(exchange, 404, "Unknown endpoint");
        }
    }

    private void start(HttpExchange exchange) throws IOException {
        VisaFlow.Application input = body(exchange, VisaFlow.Application.class);
        String number = required(input.applicationNumber(), "application_number", 200);
        String traveler = required(input.traveler(), "traveler", 300);
        List<String> documents = input.documents() == null ? List.of() : input.documents();
        for (String document : documents) {
            required(document, "document", 2000);
        }
        VisaFlow.Application application = new VisaFlow.Application(number, traveler, documents);
        String flowId = flowId(number);
        String requestId = digest(json.writeValueAsBytes(application));
        VisaFlow.State initial = new VisaFlow.State(number, VisaFlow.Phase.SUBMITTING, null, null, null, 0);

        String runId = client.startFlow(flow, flowId, application, StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .timeout(VisaFlow.APPLICATION_LIMIT)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .addLock(AttributeLock.of(flow.state)).build())
                .addAttribute(flow.state, initial)
                .addAttribute(flow.revision, initial.revision())
                .addAttribute(flow.identity, new VisaFlow.Identity(number, traveler))
                .build());
        respond(exchange, 202, Map.of("applicationNumber", number, "flowId", flowId, "runId", runId));
    }

    private VisaFlow.State readState(String flowId) {
        return client.getAttributes(flowId, flow.state).get(flow.state)
                .orElseThrow(() -> new IllegalStateException("Application state missing"));
    }

    private void choosePickup(HttpExchange exchange, String flowId) throws IOException {
        String slot = required(body(exchange, Pickup.class).slot(), "slot", 200);
        VisaFlow.State state = readState(flowId);
        if (state.phase() == VisaFlow.Phase.AWAITING_PICKUP) {
            try {
                VisaFlow stub = client.newRpcStub(VisaFlow.class, flowId);
                state = client.invokeRPC(stub::choosePickup, slot);
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException closing) {
                state = readState(flowId);
            }
        }
        if (state.phase() == VisaFlow.Phase.COMPLETED && slot.equals(state.pickupSlot())) {
            respond(exchange, 200, state);
        } else {
            respond(exchange, 409, Map.of("error", "Pickup slot cannot be selected now", "state", state));
        }
    }

    private void watch(HttpExchange exchange, String flowId) throws IOException {
        VisaFlow.State current = readState(flowId);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-cache");
        exchange.sendResponseHeaders(200, 0);
        try (OutputStream output = exchange.getResponseBody()) {
            sendState(output, current);
            while (!current.phase().terminal()) {
                boolean closed = false;
                try {
                    client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(current.revision()),
                            WATCH_WAIT);
                } catch (RequestTimeoutException idle) {
                    output.write(": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                    output.flush();
                    continue;
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
                    closed = true;
                }
                VisaFlow.State latest = readState(flowId);
                if (latest.revision() > current.revision()) {
                    sendState(output, latest);
                    current = latest;
                }
                if (closed) {
                    return;
                }
            }
        } catch (IOException disconnected) {
            // A client closing its screen can interrupt an SSE write.
        }
    }

    private void sendState(OutputStream output, VisaFlow.State state) throws IOException {
        String event = "id: " + state.revision() + "\nevent: state\ndata: "
                + json.writeValueAsString(state) + "\n\n";
        output.write(event.getBytes(StandardCharsets.UTF_8));
        output.flush();
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(BODY_LIMIT + 1);
        if (bytes.length > BODY_LIMIT) {
            throw new IllegalArgumentException("Request exceeds 128 KiB");
        }
        try {
            T input = json.readValue(bytes, type);
            if (input != null) {
                return input;
            }
        } catch (IOException invalid) {
            throw new IllegalArgumentException("Invalid JSON request");
        }
        throw new IllegalArgumentException("JSON object required");
    }

    private static String required(String value, String field, int limit) {
        if (value == null || value.isBlank() || value.length() > limit) {
            throw new IllegalArgumentException(field + " must contain between 1 and " + limit + " characters");
        }
        return value;
    }

    private static String flowId(String applicationNumber) {
        return "visa-" + digest(applicationNumber.getBytes(StandardCharsets.UTF_8));
    }

    private static String digest(byte[] value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private void methodNotAllowed(HttpExchange exchange, String method) throws IOException {
        exchange.getResponseHeaders().set("Allow", method);
        error(exchange, 405, "Method not allowed");
    }

    private void error(HttpExchange exchange, int code, String message) throws IOException {
        respond(exchange, code, Map.of("error", message));
    }

    private void respond(HttpExchange exchange, int code, Object value) throws IOException {
        byte[] response = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(code, response.length);
        exchange.getResponseBody().write(response);
    }
}
