package com.acme.purchasing;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;

/**
 * Minimal HTTP boundary (no UI):
 * <pre>
 * POST /purchase-orders                    {poNumber, supplierId, summary}  start
 * POST /purchase-orders/{poNumber}/confirm {note}                           supplier confirms
 * POST /purchase-orders/{poNumber}/decline {note}                           supplier declines
 * POST /purchase-orders/{poNumber}/cancel  {reason}                         buyer cancels
 * GET  /purchase-orders/{poNumber}                                          read state and outcome
 * </pre>
 * Status is AWAITING_ANSWER until the outcome is CONFIRMED, DECLINED or CANCELLED. Authentication
 * and authorization of suppliers and buyers belong at this boundary in a real deployment.
 */
public final class PurchaseOrderController {
    private static final ObjectMapper JSON = new ObjectMapper().findAndRegisterModules();

    private final Client client;
    private final PurchaseOrderFlow flow;

    public PurchaseOrderController(Client client, PurchaseOrderFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    static String flowId(String poNumber) {
        return "purchase-order-" + poNumber;
    }

    public HttpServer listen(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.createContext("/purchase-orders", this::handle);
        server.start();
        return server;
    }

    private void handle(HttpExchange exchange) throws IOException {
        try {
            String[] parts = exchange.getRequestURI().getPath().split("/");
            String method = exchange.getRequestMethod();
            if (parts.length == 2 && method.equals("POST")) {
                respond(exchange, 202, start(JSON.readValue(exchange.getRequestBody(), PurchaseOrderRequest.class)));
            } else if (parts.length == 3 && method.equals("GET")) {
                respond(exchange, 200, read(parts[2]));
            } else if (parts.length == 4 && method.equals("POST")) {
                JsonNode body = readBody(exchange);
                String text = body.path("note").asText(body.path("reason").asText(null));
                respond(exchange, 200, act(parts[2], parts[3], text));
            } else {
                respond(exchange, 404, Map.of("error", "unknown route"));
            }
        } catch (FlowNotFoundException notFound) {
            respond(exchange, 404, Map.of("error", "purchase order not found"));
        } catch (FlowAlreadyStartedException conflict) {
            respond(exchange, 409, Map.of("error", "purchase order number already used"));
        } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException bad) {
            respond(exchange, 400, Map.of("error", String.valueOf(bad.getMessage())));
        } catch (RuntimeException failure) {
            respond(exchange, 502, Map.of("error", failure.getClass().getSimpleName()));
        }
    }

    /** Idempotent start: the PO number fixes the Flow ID and the request ID. */
    public Map<String, Object> start(PurchaseOrderRequest request) {
        if (request.poNumber() == null || request.poNumber().isBlank() || request.poNumber().contains("/")) {
            throw new IllegalArgumentException("poNumber is required and must not contain '/'");
        }
        String flowId = flowId(request.poNumber());
        client.startFlow(flow, flowId, request, StartFlowOptions.newBuilder()
                .requestId(flowId)
                .idReusePolicy(IdReusePolicy.DEFAULT)
                .ignoreAlreadyStarted(true)
                .build());
        return Map.of("poNumber", request.poNumber(), "flowId", flowId);
    }

    /** Applies a supplier or buyer action; a late action leaves the outcome unchanged. */
    public Map<String, Object> act(String poNumber, String action, String text) {
        String flowId = flowId(poNumber);
        Map<String, Object> result = new LinkedHashMap<>();
        AnswerReceipt receipt;
        try {
            PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId);
            receipt = switch (action) {
                case "confirm" -> client.invokeRPC(stub::confirmPurchaseOrder, new SupplierAnswer(text));
                case "decline" -> client.invokeRPC(stub::declinePurchaseOrder, new SupplierAnswer(text));
                case "cancel" -> client.invokeRPC(stub::cancelPurchaseOrder, new BuyerCancellation(text));
                default -> throw new IllegalArgumentException("unknown action " + action);
            };
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // The Flow already closed: its outcome is final. Read it; do not change it.
            String outcome = read(poNumber).get("outcome") instanceof String o ? o : null;
            receipt = new AnswerReceipt(false, outcome);
        }
        result.put("accepted", receipt.accepted());
        if (!receipt.accepted()) {
            result.put("finalOutcome", receipt.outcome());
        }
        return result;
    }

    /** Reads committed state; works for open and closed purchase orders. */
    public Map<String, Object> read(String poNumber) {
        AttributeValues values = client.getAttributes(flowId(poNumber),
                flow.outcome, flow.outcomeNote, flow.fulfilmentStatus, flow.fulfilmentReference);
        Optional<String> outcome = values.get(flow.outcome);
        Map<String, Object> view = new LinkedHashMap<>();
        view.put("poNumber", poNumber);
        view.put("status", outcome.orElse("AWAITING_ANSWER"));
        view.put("outcome", outcome.orElse(null));
        view.put("note", values.get(flow.outcomeNote).orElse(null));
        view.put("fulfilmentStatus", values.get(flow.fulfilmentStatus).orElse(null));
        view.put("fulfilmentReference", values.get(flow.fulfilmentReference).orElse(null));
        return view;
    }

    private static JsonNode readBody(HttpExchange exchange) throws IOException {
        byte[] bytes = exchange.getRequestBody().readAllBytes();
        return bytes.length == 0 ? JSON.createObjectNode() : JSON.readTree(bytes);
    }

    private static void respond(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
        exchange.close();
    }
}
