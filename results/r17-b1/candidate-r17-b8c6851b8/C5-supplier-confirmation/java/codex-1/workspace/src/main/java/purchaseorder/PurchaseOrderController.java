package purchaseorder;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import purchaseorder.PurchaseOrderFlow.ActionResult;
import purchaseorder.PurchaseOrderFlow.Fulfilment;
import purchaseorder.PurchaseOrderFlow.Outcome;
import purchaseorder.PurchaseOrderFlow.Status;

import java.io.IOException;
import java.util.Map;
import java.util.regex.Pattern;

public final class PurchaseOrderController implements HttpHandler {
    private static final String ORDERS = "/purchase-orders";
    private static final Pattern ORDER_NUMBER = Pattern.compile("[A-Za-z0-9][A-Za-z0-9_.-]{0,99}");
    private static final System.Logger LOG = System.getLogger(PurchaseOrderController.class.getName());

    public record OrderState(String purchase_order_number, Status status, String note, String reason,
                             Long decided_at_millis, Fulfilment fulfilment) {}
    public record ActionResponse(ActionResult result, OrderState order) {}

    private final PurchaseOrderFlow flow;
    private final Client client;
    private final ObjectMapper json;

    PurchaseOrderController(PurchaseOrderFlow flow, Client client, ObjectMapper json) {
        this.flow = flow;
        this.client = client;
        this.json = json;
    }

    public String start(String order) {
        String id = flowId(order);
        return client.startFlow(flow, id, order, StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId(id)
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.orderNumber, order)
                .build());
    }

    public OrderState get(String order) {
        AttributeValues values = client.getAttributes(flowId(order), flow.orderNumber, flow.outcome,
                flow.fulfilment);
        String storedNumber = values.get(flow.orderNumber).orElseThrow();
        Outcome outcome = values.get(flow.outcome).orElse(null);
        Fulfilment handoff = values.get(flow.fulfilment).orElse(null);
        if (outcome == null) {
            return new OrderState(storedNumber, Status.WAITING, null, null, null, handoff);
        }
        return new OrderState(storedNumber, outcome.status(), outcome.note(), outcome.reason(),
                outcome.decidedAtMillis(), handoff);
    }

    public ActionResponse act(String order, String action, String note) {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(order));
        ActionResult result;
        try {
            result = switch (action) {
                case "confirm" -> client.invokeRPC(stub::confirm, PurchaseOrderFlow.requireNote(note));
                case "decline" -> client.invokeRPC(stub::decline, PurchaseOrderFlow.requireNote(note));
                case "cancel" -> client.invokeRPC(stub::cancel);
                default -> throw new IllegalArgumentException("Unknown action");
            };
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException e) {
            OrderState state = get(order);
            if (state.status() == Status.WAITING) {
                throw e;
            }
            return new ActionResponse(ActionResult.ALREADY_DECIDED, state);
        }
        return new ActionResponse(result, get(order));
    }

    private static String flowId(String order) {
        if (order == null || !ORDER_NUMBER.matcher(order).matches()) {
            throw new IllegalArgumentException("Invalid purchase order number");
        }
        return "purchase-order-" + order;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (IllegalArgumentException e) {
                respond(exchange, 400, Map.of("error", e.getMessage()));
            } catch (FlowNotFoundException e) {
                respond(exchange, 404, Map.of("error", "Purchase order not found"));
            } catch (FlowAlreadyStartedException e) {
                respond(exchange, 409, Map.of("error", "Purchase order number is already in use"));
            } catch (DexServiceException e) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed", e);
                respond(exchange, 503, Map.of("error", "Dex could not complete this request"));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        String method = exchange.getRequestMethod();
        if (ORDERS.equals(path)) {
            if ("POST".equals(method)) {
                String order = readObject(exchange).path("purchase_order_number").textValue();
                String run = start(order);
                exchange.getResponseHeaders().set("Location", ORDERS + "/" + order);
                respond(exchange, 201, Map.of("purchase_order_number", order, "run_id", run));
            } else {
                methodNotAllowed(exchange, "POST");
            }
            return;
        }
        String[] segments = path.split("/", -1);
        if (segments.length >= 3 && "purchase-orders".equals(segments[1])) {
            String order = segments[2];
            if (segments.length == 3 && !order.isEmpty()) {
                if ("GET".equals(method)) {
                    respond(exchange, 200, get(order));
                } else {
                    methodNotAllowed(exchange, "GET");
                }
                return;
            }
            if (segments.length == 4 && !order.isEmpty()) {
                String action = segments[3];
                if ("confirm".equals(action) || "decline".equals(action) || "cancel".equals(action)) {
                    if (!"POST".equals(method)) {
                        methodNotAllowed(exchange, "POST");
                        return;
                    }
                    String note = "cancel".equals(action) ? null : readObject(exchange).path("note").textValue();
                    ActionResponse response = act(order, action, note);
                    int code = switch (response.result()) {
                        case APPLIED -> 200;
                        case RECEIVED -> 202;
                        default -> 409;
                    };
                    respond(exchange, code, response);
                    return;
                }
            }
        }
        respond(exchange, 404, Map.of("error", "Route not found"));
    }

    private JsonNode readObject(HttpExchange exchange) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(8193);
        if (body.length > 8192) {
            throw new IllegalArgumentException("Request body exceeds 8192 bytes");
        }
        JsonNode value;
        try {
            value = json.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .readTree(body);
        } catch (JsonProcessingException e) {
            throw new IllegalArgumentException("Invalid JSON");
        }
        if (value == null || !value.isObject()) {
            throw new IllegalArgumentException("Expected a JSON object");
        }
        return value;
    }

    private void methodNotAllowed(HttpExchange exchange, String allow) throws IOException {
        exchange.getResponseHeaders().set("Allow", allow);
        respond(exchange, 405, Map.of("error", "Method not allowed"));
    }

    private void respond(HttpExchange exchange, int code, Object result) throws IOException {
        byte[] bytes = json.writeValueAsBytes(result);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(code, bytes.length);
        exchange.getResponseBody().write(bytes);
    }
}
