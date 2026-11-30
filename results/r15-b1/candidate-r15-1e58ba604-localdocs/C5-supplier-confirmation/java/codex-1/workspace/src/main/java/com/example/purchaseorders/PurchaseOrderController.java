package com.example.purchaseorders;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.time.Instant;
import java.util.Map;
import java.util.function.Supplier;

import static com.example.purchaseorders.PurchaseOrderFlow.ActionResult;
import static com.example.purchaseorders.PurchaseOrderFlow.Order;
import static com.example.purchaseorders.PurchaseOrderFlow.State;
import static com.example.purchaseorders.PurchaseOrderFlow.Status;

public final class PurchaseOrderController implements HttpHandler {
    private static final String COLLECTION = "/purchase-orders";
    private static final int MAX_BODY_BYTES = 8192;
    private final Client client;
    private final PurchaseOrderFlow flow;
    private final ObjectMapper json;

    public PurchaseOrderController(Client client, PurchaseOrderFlow flow, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.json = json;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (BadRequest | JsonProcessingException invalid) {
                send(exchange, 400, Map.of("error", invalid instanceof BadRequest
                        ? invalid.getMessage() : "Invalid JSON"));
            } catch (FlowAlreadyStartedException duplicate) {
                send(exchange, 409, Map.of("error", "Purchase order already exists"));
            } catch (FlowNotFoundException missing) {
                send(exchange, 404, Map.of("error", "Purchase order not found"));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                send(exchange, 503, Map.of("error", "Request interrupted"));
            } catch (DexServiceException unavailable) {
                System.getLogger(getClass().getName()).log(System.Logger.Level.WARNING,
                        "Dex request failed with " + unavailable.getCode());
                send(exchange, 503, Map.of("error", "Dex could not complete the request. Read the order before retrying."));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException, InterruptedException {
        String method = exchange.getRequestMethod();
        String path = exchange.getRequestURI().getPath();
        if (COLLECTION.equals(path) && "POST".equals(method)) {
            String number = orderNumber(text(readBody(exchange), "purchaseOrderNumber"));
            Order order = new Order(number);
            State state = State.waiting(order, Instant.now());
            String runId = client.startFlow(flow, flowId(number), order, StartFlowOptions.newBuilder()
                    .idReusePolicy(IdReusePolicy.DISALLOW)
                    .addAttribute(flow.orderState, state)
                    .build());
            exchange.getResponseHeaders().set("Location", COLLECTION + "/" + number);
            send(exchange, 201, Map.of("flowId", flowId(number), "runId", runId, "order", state));
            return;
        }
        if (path.startsWith(COLLECTION + "/")) {
            String[] segments = path.substring(COLLECTION.length() + 1).split("/", -1);
            String id = flowId(orderNumber(segments[0]));
            if (segments.length == 1 && "GET".equals(method)) {
                send(exchange, 200, read(id));
                return;
            }
            if (segments.length == 2 && "POST".equals(method)) {
                PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, id);
                Supplier<ActionResult> action = switch (segments[1]) {
                    case "confirm" -> {
                        String note = note(exchange);
                        yield () -> client.invokeRPC(stub::confirm, note);
                    }
                    case "decline" -> {
                        String note = note(exchange);
                        yield () -> client.invokeRPC(stub::decline, note);
                    }
                    case "cancel" -> () -> client.invokeRPC(stub::cancel);
                    default -> null;
                };
                if (action != null) {
                    ActionResult result = invoke(id, action);
                    send(exchange, result.accepted() && result.order().status() == Status.WAITING ? 202 : 200,
                            result);
                    return;
                }
            }
        }
        send(exchange, 404, Map.of("error", "Endpoint not found"));
    }

    private ActionResult invoke(String flowId, Supplier<ActionResult> action) throws InterruptedException {
        for (int attempt = 0; ; attempt++) {
            try {
                return action.get();
            } catch (RpcLockConflictException busy) {
                if (attempt == 6) {
                    throw busy;
                }
                // Dex denied this invocation before dispatch, so it is safe to retry.
                Thread.sleep(5L << attempt);
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
                return new ActionResult(false, read(flowId));
            }
        }
    }

    private State read(String id) {
        return client.getAttributes(id, flow.orderState).get(flow.orderState)
                .orElseThrow(() -> new IllegalStateException("Purchase order is missing its initial state"));
    }

    private JsonNode readBody(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (bytes.length > MAX_BODY_BYTES) {
            throw new BadRequest("Request body is too large");
        }
        return json.readTree(bytes);
    }

    private String note(HttpExchange exchange) throws IOException {
        String note = text(readBody(exchange), "note").strip();
        if (note.isEmpty() || note.length() > 500) {
            throw new BadRequest("note must contain 1 to 500 characters");
        }
        return note;
    }

    private static String text(JsonNode body, String field) {
        JsonNode value = body == null ? null : body.get(field);
        if (value == null || !value.isTextual()) {
            throw new BadRequest(field + " is required and must be a string");
        }
        return value.asText();
    }

    private static String orderNumber(String number) {
        if (!number.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,79}")) {
            throw new BadRequest("Invalid purchase order number");
        }
        return number;
    }

    private static String flowId(String orderNumber) {
        return "purchase-order-" + orderNumber;
    }

    private void send(HttpExchange exchange, int status, Object response) throws IOException {
        byte[] body = json.writeValueAsBytes(response);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }

    private static final class BadRequest extends RuntimeException {
        BadRequest(String message) {
            super(message);
        }
    }
}
