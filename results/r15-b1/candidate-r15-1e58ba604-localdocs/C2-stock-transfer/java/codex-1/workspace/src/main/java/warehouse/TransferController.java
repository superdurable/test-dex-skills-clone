package warehouse;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.json.JsonMapper;
import com.sun.net.httpserver.HttpExchange;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import warehouse.TransferFlow.TransferRequest;

import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;

final class TransferController {
    private static final String PREFIX = "/transfers/";
    private static final int MAX_BODY_BYTES = 64 * 1024;
    private static final System.Logger LOG = System.getLogger(TransferController.class.getName());

    private final Client client;
    private final TransferFlow flow;
    private final JsonMapper json = JsonMapper.builder()
            .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
            .build();

    TransferController(Client client, TransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            String path = exchange.getRequestURI().getPath();
            if (!path.startsWith(PREFIX)) {
                error(exchange, 404, "Use /transfers/{transferId}.");
                return;
            }
            String transferId = canonicalId(path.substring(PREFIX.length()));
            if (transferId == null) {
                error(exchange, 400, "Transfer ID must be a UUID.");
                return;
            }
            try {
                switch (exchange.getRequestMethod()) {
                    case "PUT" -> start(exchange, transferId);
                    case "GET" -> read(exchange, transferId);
                    default -> {
                        exchange.getResponseHeaders().set("Allow", "PUT, GET");
                        error(exchange, 405, "Use PUT or GET.");
                    }
                }
            } catch (FlowNotFoundException missing) {
                error(exchange, 404, "Transfer not found.");
            } catch (FlowAlreadyStartedException conflict) {
                error(exchange, 409, "This transfer ID has already been used with different input.");
            } catch (DexServiceException unavailable) {
                LOG.log(System.Logger.Level.WARNING, "Dex request for " + transferId, unavailable);
                error(exchange, 503, "Dex is unavailable. Retry using the same transfer ID.");
            }
        }
    }

    private void start(HttpExchange exchange, String transferId) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (body.length > MAX_BODY_BYTES) {
            error(exchange, 413, "Transfer request exceeds 64 KiB.");
            return;
        }
        TransferRequest transfer;
        try {
            transfer = json.readValue(body, TransferRequest.class);
        } catch (JsonProcessingException invalid) {
            error(exchange, 400, "Provide valid sourceWarehouse, destinationWarehouse, product, quantity, and optional note.");
            return;
        }
        if (transfer == null) {
            error(exchange, 400, "Provide a transfer request.");
            return;
        }

        String runId = client.startFlow(flow, transferId, transfer, StartFlowOptions.newBuilder()
                .requestId(fingerprint(transfer))
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.request, transfer)
                .addAttribute(flow.state, TransferFlow.State.inProgress(TransferFlow.STOCK_CHECK))
                .build());
        exchange.getResponseHeaders().set("Location", PREFIX + transferId);
        write(exchange, 202, Map.of("transferId", transferId, "runId", runId));
    }

    private void read(HttpExchange exchange, String transferId) throws IOException {
        var values = client.getAttributes(transferId, flow.request, flow.state);
        TransferRequest transfer = values.get(flow.request).orElseThrow();
        TransferFlow.State state = values.get(flow.state).orElseThrow();
        write(exchange, 200, new View(transferId, transfer, state.status(), state.stage(),
                state.reversal(), state.detail()));
    }

    private String fingerprint(TransferRequest transfer) throws JsonProcessingException {
        try {
            byte[] encoded = json.writeValueAsBytes(transfer);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(encoded));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("SHA-256 is unavailable.", impossible);
        }
    }

    private static String canonicalId(String value) {
        try {
            String canonical = UUID.fromString(value).toString();
            return canonical.equalsIgnoreCase(value) ? canonical : null;
        } catch (IllegalArgumentException invalid) {
            return null;
        }
    }

    private void error(HttpExchange exchange, int status, String message) throws IOException {
        write(exchange, status, Map.of("error", message));
    }

    private void write(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] body = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.getResponseHeaders().set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }

    private record View(String transferId, TransferRequest transfer, String status,
                        String stage, String reversal, String detail) {}
}
