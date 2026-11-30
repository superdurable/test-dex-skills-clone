package warehouse;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.io.IOException;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class TransferController implements HttpHandler {
    private static final Pattern PATH = Pattern.compile("/transfers/([A-Za-z0-9][A-Za-z0-9_-]{0,79})");
    private static final int MAX_BODY_BYTES = 16 * 1024;
    private final Client client;
    private final TransferFlow flow;
    private final ObjectMapper json;

    TransferController(Client client, TransferFlow flow, ObjectMapper json) {
        this.client = client;
        this.flow = flow;
        this.json = json;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Matcher path = PATH.matcher(exchange.getRequestURI().getRawPath());
            if (!path.matches()) {
                reply(exchange, 404, Map.of("error", "Expected /transfers/{id}"));
                return;
            }
            String id = path.group(1);
            try {
                switch (exchange.getRequestMethod()) {
                    case "POST" -> start(exchange, id);
                    case "GET" -> read(exchange, id);
                    default -> {
                        exchange.getResponseHeaders().set("Allow", "GET, POST");
                        reply(exchange, 405, Map.of("error", "Method not allowed"));
                    }
                }
            } catch (FlowNotFoundException e) {
                reply(exchange, 404, Map.of("error", "Unknown transfer"));
            } catch (DexServiceException e) {
                System.err.println("Dex request for transfer " + id + " failed: " + e);
                reply(exchange, 503, Map.of("error", "Dex could not confirm the request. Retry with the same transfer ID."));
            }
        }
    }

    private void start(HttpExchange exchange, String id) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (body.length > MAX_BODY_BYTES) {
            reply(exchange, 413, Map.of("error", "Transfer request exceeds 16 KiB"));
            return;
        }
        TransferRequest request;
        try {
            request = json.readValue(body, TransferRequest.class);
            if (request == null) {
                reply(exchange, 400, Map.of("error", "A transfer request is required"));
                return;
            }
        } catch (JsonProcessingException e) {
            reply(exchange, 400, Map.of("error", "Provide distinct sourceWarehouse and destinationWarehouse, "
                    + "a product, a positive integer quantity, and an optional note"));
            return;
        }

        try {
            client.startFlow(flow, id, request, StartFlowOptions.newBuilder()
                    .idReusePolicy(IdReusePolicy.DISALLOW)
                    .requestId(id)
                    .addAttribute(flow.request, request)
                    .addAttribute(flow.state, TransferFlow.State.inProgress("CHECK_STOCK"))
                    .build());
        } catch (FlowAlreadyStartedException e) {
            if (client.getAttributes(id, flow.request).get(flow.request).filter(request::equals).isEmpty()) {
                reply(exchange, 409, Map.of("error", "This transfer ID is already in use"));
                return;
            }
        }
        exchange.getResponseHeaders().set("Location", "/transfers/" + id);
        reply(exchange, 202, Map.of("transferId", id));
    }

    private void read(HttpExchange exchange, String id) throws IOException {
        AttributeValues values = client.getAttributes(id, flow.request, flow.state);
        TransferRequest request = values.get(flow.request).orElse(null);
        TransferFlow.State state = values.get(flow.state).orElse(null);
        if (request == null || state == null) {
            reply(exchange, 404, Map.of("error", "Unknown transfer"));
            return;
        }
        reply(exchange, 200, new TransferView(id, request, state.status(), state.stage(), state.reversal(), state.reason()));
    }

    private void reply(HttpExchange exchange, int code, Object body) throws IOException {
        byte[] response = json.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(code, response.length);
        exchange.getResponseBody().write(response);
    }

    private record TransferView(String transferId, TransferRequest request, TransferFlow.Status status,
                                String stage, TransferFlow.Reversal reversal, String reason) {}
}
