package visa;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class VisaHttpApi implements AutoCloseable {
    private static final String BASE = "/applications";
    private static final int MAX_BODY = 1024 * 1024;
    private final VisaController controller;
    private final ObjectMapper json = new ObjectMapper();
    private final HttpServer server;
    private final ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();

    record Pickup(String slot) {}

    VisaHttpApi(VisaController controller, int port) throws IOException {
        this.controller = controller;
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 32);
        server.setExecutor(executor);
        server.createContext(BASE, this::handle);
        server.start();
    }

    int port() {
        return server.getAddress().getPort();
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (IllegalArgumentException | JsonProcessingException invalid) {
                reply(exchange, 400, Map.of("error", "Invalid request body, application number, slot, or idempotency key"));
            } catch (FlowNotFoundException missing) {
                reply(exchange, 404, Map.of("error", "Application not found"));
            } catch (FlowAlreadyStartedException conflict) {
                reply(exchange, 409, Map.of("error", "Application number already exists"));
            } catch (RpcLockConflictException busy) {
                exchange.getResponseHeaders().set("Retry-After", "1");
                reply(exchange, 409, Map.of("error", "Application is busy. Retry the same pickup slot."));
            } catch (DexServiceException unavailable) {
                reply(exchange, 503, Map.of("error", "Dex request failed. Retry with the same input and idempotency key."));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getRawPath();
        String method = exchange.getRequestMethod();
        if (path.equals(BASE)) {
            if (!method.equals("POST")) {
                methodNotAllowed(exchange, "POST");
                return;
            }
            var input = body(exchange, VisaApplicationFlow.Application.class);
            String runId = controller.start(input, exchange.getRequestHeaders().getFirst("Idempotency-Key"));
            reply(exchange, 202, Map.of("applicationNumber", input.applicationNumber(), "runId", runId));
            return;
        }
        String[] parts = path.startsWith(BASE + "/")
                ? path.substring(BASE.length() + 1).split("/", -1) : new String[0];
        if (parts.length == 0 || parts[0].isEmpty() || parts.length > 2) {
            reply(exchange, 404, Map.of("error", "Unknown route"));
            return;
        }
        String number = URLDecoder.decode(parts[0].replace("+", "%2B"), StandardCharsets.UTF_8);
        String action = parts.length == 1 ? "" : parts[1];
        switch (action) {
            case "" -> {
                if (method.equals("GET")) {
                    reply(exchange, 200, controller.read(number));
                } else {
                    methodNotAllowed(exchange, "GET");
                }
            }
            case "pickup" -> {
                if (!method.equals("POST")) {
                    methodNotAllowed(exchange, "POST");
                    return;
                }
                var result = controller.selectPickup(number, body(exchange, Pickup.class).slot());
                reply(exchange, result == VisaApplicationFlow.PickupResult.ACCEPTED ? 200 : 409,
                        Map.of("result", result));
            }
            case "events" -> {
                if (method.equals("GET")) {
                    events(exchange, number);
                } else {
                    methodNotAllowed(exchange, "GET");
                }
            }
            default -> reply(exchange, 404, Map.of("error", "Unknown route"));
        }
    }

    private void events(HttpExchange exchange, String applicationNumber) throws IOException {
        VisaApplicationFlow.State snapshot = controller.read(applicationNumber);
        exchange.getResponseHeaders().set("Content-Type", "text/event-stream; charset=utf-8");
        exchange.getResponseHeaders().set("Cache-Control", "no-cache");
        exchange.sendResponseHeaders(200, 0);
        try (OutputStream output = exchange.getResponseBody()) {
            writeEvent(output, snapshot);
            while (!snapshot.finished) {
                boolean closed = false;
                try {
                    controller.waitForChange(applicationNumber, snapshot.revision, Duration.ofSeconds(15));
                } catch (RequestTimeoutException heartbeat) {
                    output.write(": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                    output.flush();
                } catch (FlowClosingException | FlowNotActiveOrNotFoundException done) {
                    closed = true;
                }
                var next = controller.read(applicationNumber);
                if (next.revision != snapshot.revision) {
                    writeEvent(output, next);
                    snapshot = next;
                }
                if (closed) {
                    return;
                }
            }
        } catch (DexServiceException reconnect) {
            // Headers are already sent. Closing lets the caller reconnect and read a fresh snapshot.
        }
    }

    private void writeEvent(OutputStream output, VisaApplicationFlow.State state) throws IOException {
        String event = "id: " + state.revision + "\nevent: state\ndata: " + json.writeValueAsString(state) + "\n\n";
        output.write(event.getBytes(StandardCharsets.UTF_8));
        output.flush();
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
        if (bytes.length > MAX_BODY) {
            throw new IllegalArgumentException("Request body too large");
        }
        T value = json.readValue(bytes, type);
        if (value == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        return value;
    }

    private void methodNotAllowed(HttpExchange exchange, String method) throws IOException {
        exchange.getResponseHeaders().set("Allow", method);
        reply(exchange, 405, Map.of("error", "Method not allowed"));
    }

    private void reply(HttpExchange exchange, int code, Object value) throws IOException {
        byte[] bytes = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(code, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    @Override
    public void close() {
        server.stop(0);
        executor.shutdownNow();
    }
}
