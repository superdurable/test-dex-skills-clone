package agency.visa;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.grpc.Status;
import io.superdurable.dex.AttributeMatch;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowTimeoutHandlerOptions;
import io.superdurable.dex.FlowTimeoutPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.WaitForAttributeOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.Map;

final class VisaController {
    private static final String ROUTE = "/applications";
    private static final int MAX_BODY_BYTES = 256 * 1024;
    private static final WaitForAttributeOptions UPDATE_WAIT = WaitForAttributeOptions.newBuilder()
            .requestTimeout(Duration.ofSeconds(25)).build();

    private final Client client;
    private final VisaApplicationFlow flow;
    private final ObjectMapper json;

    record Snapshot(String applicationNumber, String caseNumber, VisaApplicationFlow.Status status,
                    VisaApplicationFlow.CheckStatus checkStatus, boolean checkOverdue, String pickupSlot,
                    long revision, boolean terminal) {}

    VisaController(Client client, VisaApplicationFlow flow, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.json = json;
    }

    void register(HttpServer server) {
        server.createContext(ROUTE, this::handle);
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (JsonProcessingException | IllegalArgumentException invalid) {
                error(exchange, 400, "Invalid request");
            } catch (FlowNotFoundException missing) {
                error(exchange, 404, "Application not found");
            } catch (FlowAlreadyStartedException duplicate) {
                error(exchange, 409, "An application already uses that application number");
            } catch (RpcLockConflictException busy) {
                exchange.getResponseHeaders().set("Retry-After", "1");
                error(exchange, 503, "Application is busy. Retry the request.");
            } catch (DexServiceException failure) {
                System.err.println("Dex request failed: " + failure.getCode() + "/" + failure.getSubStatus());
                Status.Code code = failure.getCode();
                int httpStatus = code == Status.Code.DEADLINE_EXCEEDED || code == Status.Code.UNAVAILABLE ? 503 : 500;
                error(exchange, httpStatus, "Application service request failed");
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getRawPath();
        String method = exchange.getRequestMethod();
        if (path.equals(ROUTE)) {
            if ("POST".equals(method)) {
                start(exchange);
            } else {
                methodNotAllowed(exchange, "POST");
            }
            return;
        }
        if (!path.startsWith(ROUTE + "/")) {
            error(exchange, 404, "Route not found");
            return;
        }
        String[] segments = path.substring(ROUTE.length() + 1).split("/", -1);
        String applicationNumber = URLDecoder.decode(segments[0].replace("+", "%2B"), StandardCharsets.UTF_8);
        if (applicationNumber.isBlank()) {
            error(exchange, 404, "Application not found");
            return;
        }

        String flowId = flowId(applicationNumber);
        if (segments.length == 1) {
            if ("GET".equals(method)) {
                send(exchange, 200, state(flowId));
            } else {
                methodNotAllowed(exchange, "GET");
            }
        } else if (segments.length == 2 && segments[1].equals("pickup-slot")) {
            if ("POST".equals(method)) {
                chooseSlot(exchange, flowId);
            } else {
                methodNotAllowed(exchange, "POST");
            }
        } else if (segments.length == 2 && segments[1].equals("updates")) {
            if ("GET".equals(method)) {
                watch(exchange, flowId);
            } else {
                methodNotAllowed(exchange, "GET");
            }
        } else {
            error(exchange, 404, "Route not found");
        }
    }

    private void start(HttpExchange exchange) throws IOException {
        VisaApplicationFlow.Application input = readBody(exchange, VisaApplicationFlow.Application.class);
        String flowId = flowId(input.applicationNumber());
        String runId = client.startFlow(flow, flowId, input, StartFlowOptions.newBuilder()
                .requestId(digest(json.writeValueAsBytes(input)))
                .ignoreAlreadyStarted(true)
                .timeout(flow.applicationLimit())
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .addLock(AttributeLock.of(flow.status))
                        .addLock(AttributeLock.of(flow.caseNumber))
                        .durability(StepDurability.SYNC)
                        .build())
                .addAttribute(flow.applicant, new VisaApplicationFlow.Applicant(input.applicationNumber(), input.traveler()))
                .addAttribute(flow.status, VisaApplicationFlow.Status.SUBMITTING)
                .addAttribute(flow.revision, 0L)
                .build());
        send(exchange, 202, Map.of("applicationNumber", input.applicationNumber(), "runId", runId));
    }

    private void chooseSlot(HttpExchange exchange, String flowId) throws IOException {
        VisaApplicationFlow.PickupRequest request = readBody(exchange, VisaApplicationFlow.PickupRequest.class);
        if (request.slot() == null || request.slot().isBlank()) {
            error(exchange, 400, "slot is required");
            return;
        }
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class, flowId);
        try {
            VisaApplicationFlow.PickupResult result = client.invokeRPC(stub::choosePickupSlot, request);
            if (!result.accepted()) {
                error(exchange, 409, result.reason());
                return;
            }
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            Snapshot snapshot = state(flowId);
            if (snapshot.status() != VisaApplicationFlow.Status.COMPLETED
                    || !request.slot().equals(snapshot.pickupSlot())) {
                error(exchange, 409, "The application is not awaiting a pickup slot");
                return;
            }
        }
        send(exchange, 200, state(flowId));
    }

    private void watch(HttpExchange exchange, String flowId) throws IOException {
        String query = exchange.getRequestURI().getRawQuery();
        if (query == null || !query.matches("after=[0-9]+")) {
            error(exchange, 400, "Supply a nonnegative after revision");
            return;
        }
        long after = Long.parseLong(query.substring("after=".length()));
        Snapshot snapshot = state(flowId);
        if (snapshot.revision() <= after && !snapshot.terminal()) {
            try {
                client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThan(after), UPDATE_WAIT);
            } catch (RequestTimeoutException | FlowClosingException | FlowNotActiveOrNotFoundException ended) {
                // Read again for a change that committed during the timeout or close.
            }
            snapshot = state(flowId);
        }
        if (snapshot.revision() > after) {
            send(exchange, 200, snapshot);
        } else {
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.sendResponseHeaders(204, -1);
        }
    }

    private Snapshot state(String flowId) {
        AttributeValues values = client.getAttributes(flowId, flow.applicant, flow.caseNumber, flow.status,
                flow.checkStatus, flow.checkOverdue, flow.pickupSlot, flow.revision);
        VisaApplicationFlow.Status status = values.get(flow.status).orElseThrow();
        return new Snapshot(values.get(flow.applicant).orElseThrow().applicationNumber(),
                values.get(flow.caseNumber).orElse(null), status, values.get(flow.checkStatus).orElse(null),
                values.get(flow.checkOverdue).orElse(false), values.get(flow.pickupSlot).orElse(null),
                values.get(flow.revision).orElseThrow(), status.terminal);
    }

    private <T> T readBody(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (body.length > MAX_BODY_BYTES) {
            throw new IllegalArgumentException("Request body is too large");
        }
        T value = json.readValue(body, type);
        if (value == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        return value;
    }

    private void methodNotAllowed(HttpExchange exchange, String method) throws IOException {
        exchange.getResponseHeaders().set("Allow", method);
        error(exchange, 405, "Method not allowed");
    }

    private void error(HttpExchange exchange, int status, String message) throws IOException {
        send(exchange, status, Map.of("error", message));
    }

    private void send(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] bytes = json.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    private static String flowId(String applicationNumber) {
        return "visa-" + digest(applicationNumber.getBytes(StandardCharsets.UTF_8));
    }

    private static String digest(byte[] value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value));
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }
}
