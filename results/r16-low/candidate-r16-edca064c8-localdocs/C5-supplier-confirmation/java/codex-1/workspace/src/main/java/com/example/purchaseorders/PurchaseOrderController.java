package com.example.purchaseorders;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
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
import java.net.InetSocketAddress;
import java.time.Clock;
import java.time.Instant;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;
import java.util.regex.Pattern;

final class PurchaseOrderController implements AutoCloseable {
    private static final String ROOT = "/purchase-orders";
    private static final Pattern ORDER_NUMBER = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._-]{0,127}");
    private static final int MAX_BODY = 8192;

    private final Client client;
    private final PurchaseOrderFlow flow;
    private final Clock clock;
    private final ObjectMapper json;
    private final HttpServer server;
    private final ExecutorService executor = Executors.newFixedThreadPool(8);
    private final AtomicBoolean closed = new AtomicBoolean();

    PurchaseOrderController(Client client, PurchaseOrderFlow flow, Clock clock, ObjectMapper json,
                            int port) throws IOException {
        this.client = client;
        this.flow = flow;
        this.clock = clock;
        this.json = json;
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext(ROOT, this::handle);
        server.setExecutor(executor);
    }

    void start() {
        server.start();
        System.out.println("Purchase order controller listening on http://127.0.0.1:"
                + server.getAddress().getPort());
    }

    private void handle(HttpExchange exchange) throws IOException {
        try {
            route(exchange);
        } catch (IllegalArgumentException invalid) {
            error(exchange, 400, invalid.getMessage());
        } catch (FlowNotFoundException missing) {
            error(exchange, 404, "purchase order not found");
        } catch (RpcLockConflictException busy) {
            exchange.getResponseHeaders().set("Retry-After", "1");
            error(exchange, 503, "purchase order is busy");
        } catch (DexServiceException unavailable) {
            System.err.println("Dex request failed: " + unavailable);
            error(exchange, 503, "Dex request failed. Read the current order before retrying");
        } catch (RuntimeException unexpected) {
            unexpected.printStackTrace(System.err);
            error(exchange, 500, "internal error");
        } finally {
            exchange.close();
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String method = exchange.getRequestMethod();
        if (path.equals(ROOT)) {
            if (!method.equals("POST")) {
                methodNotAllowed(exchange, "POST");
                return;
            }
            place(exchange);
            return;
        }
        if (!path.startsWith(ROOT + "/")) {
            error(exchange, 404, "unknown route");
            return;
        }

        String[] parts = path.substring(ROOT.length() + 1).split("/", -1);
        String number = requireNumber(parts[0]);
        if (parts.length == 1) {
            if (!method.equals("GET")) {
                methodNotAllowed(exchange, "GET");
                return;
            }
            send(exchange, 200, view(read(number)));
        } else if (parts.length == 2 && isAction(parts[1])) {
            if (!method.equals("POST")) {
                methodNotAllowed(exchange, "POST");
                return;
            }
            act(exchange, number, parts[1]);
        } else {
            error(exchange, 404, "unknown route");
        }
    }

    private void place(HttpExchange exchange) throws IOException {
        String number = requireNumber(textField(exchange, "purchase_order_number"));
        long deadline = clock.instant().plus(PurchaseOrderFlow.RESPONSE_WINDOW).toEpochMilli();
        PurchaseOrderFlow.OrderState initial = PurchaseOrderFlow.OrderState.waiting(number, deadline);
        try {
            client.startFlow(flow, flowId(number), null, StartFlowOptions.newBuilder()
                    .requestId("place:" + number)
                    .idReusePolicy(IdReusePolicy.DISALLOW)
                    .addAttribute(flow.order, initial)
                    .build());
        } catch (FlowAlreadyStartedException repeated) {
            // Each order number identifies exactly one placement.
        }
        exchange.getResponseHeaders().set("Location", ROOT + "/" + number);
        send(exchange, 201, view(read(number)));
    }

    private void act(HttpExchange exchange, String number, String action) throws IOException {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(number));
        PurchaseOrderFlow.ActionResult result;
        try {
            if (action.equals("cancel")) {
                result = retryLock(() -> client.invokeRPC(stub::cancel));
            } else {
                PurchaseOrderFlow.Note note = new PurchaseOrderFlow.Note(textField(exchange, "note"));
                PurchaseOrderFlow.requireNote(note);
                result = action.equals("confirm")
                        ? retryLock(() -> client.invokeRPC(stub::confirm, note))
                        : retryLock(() -> client.invokeRPC(stub::decline, note));
            }
        } catch (FlowClosingException | FlowNotActiveOrNotFoundException closedOrMissing) {
            send(exchange, 409, view(read(number)));
            return;
        }
        int status = result.accepted() ? (action.equals("decline") ? 202 : 200) : 409;
        send(exchange, status, view(result.state()));
    }

    private PurchaseOrderFlow.OrderState read(String number) {
        return client.getAttributes(flowId(number), flow.order).get(flow.order).orElseThrow();
    }

    private static <T> T retryLock(Supplier<T> call) {
        for (int delay = 5; ; delay *= 2) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                if (delay > 160) {
                    throw busy;
                }
                try {
                    Thread.sleep(delay);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw busy;
                }
            }
        }
    }

    private String textField(HttpExchange exchange, String field) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
        if (body.length > MAX_BODY) {
            throw new IllegalArgumentException("request body is too large");
        }
        JsonNode object;
        try {
            object = json.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .readTree(body);
        } catch (JsonProcessingException invalid) {
            throw new IllegalArgumentException("invalid JSON request body");
        }
        JsonNode value = object == null ? null : object.get(field);
        if (value == null || !value.isTextual()) {
            throw new IllegalArgumentException(field + " must be a string");
        }
        return value.textValue();
    }

    private ObjectNode view(PurchaseOrderFlow.OrderState order) {
        ObjectNode body = json.createObjectNode()
                .put("purchase_order_number", order.number())
                .put("status", wireName(order.status()))
                .put("deadline", Instant.ofEpochMilli(order.deadline()).toString());
        if (order.reason() != null) {
            body.put("reason", wireName(order.reason()))
                    .put("decided_at", Instant.ofEpochMilli(order.decidedAt()).toString());
        }
        if (order.note() != null) {
            body.put("note", order.note());
        }
        if (order.handoff() != null) {
            body.put("fulfilment_status", wireName(order.handoff()));
        }
        if (order.fulfilmentNumber() != null) {
            body.put("fulfilment_number", order.fulfilmentNumber());
        }
        return body;
    }

    private static String wireName(Enum<?> value) {
        return value.name().toLowerCase(Locale.ROOT);
    }

    private static boolean isAction(String action) {
        return action.equals("confirm") || action.equals("decline") || action.equals("cancel");
    }

    static String flowId(String number) {
        return "purchase-order-" + number;
    }

    private static String requireNumber(String number) {
        if (!ORDER_NUMBER.matcher(number).matches()) {
            throw new IllegalArgumentException("invalid purchase_order_number");
        }
        return number;
    }

    private void methodNotAllowed(HttpExchange exchange, String allowed) throws IOException {
        exchange.getResponseHeaders().set("Allow", allowed);
        error(exchange, 405, "method not allowed");
    }

    private void error(HttpExchange exchange, int status, String message) throws IOException {
        send(exchange, status, Map.of("error", message));
    }

    private void send(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] encoded = json.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, encoded.length);
        exchange.getResponseBody().write(encoded);
    }

    @Override
    public void close() {
        if (closed.compareAndSet(false, true)) {
            server.stop(1);
            executor.shutdownNow();
        }
    }
}
