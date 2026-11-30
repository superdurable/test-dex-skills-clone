package exam;

import com.fasterxml.jackson.core.JacksonException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import exam.Marking.Admission;
import exam.Marking.InitialBatch;
import exam.Marking.Sheet;

final class MarkingHttpApi implements AutoCloseable {
    private static final int MAX_BODY_BYTES = 2 * 1024 * 1024;
    private static final System.Logger LOG = System.getLogger(MarkingHttpApi.class.getName());

    private final HttpServer server;
    private final ObjectMapper json;
    private final MarkingController marking;
    private final ExecutorService requests = Executors.newFixedThreadPool(32);

    record ErrorBody(String code, String message) {}

    MarkingHttpApi(InetSocketAddress bind, ObjectMapper json, MarkingController marking) throws IOException {
        this.json = json;
        this.marking = marking;
        server = HttpServer.create(bind, 64);
        server.setExecutor(requests);
        server.createContext("/", this::handle);
    }

    void start() {
        server.start();
    }

    int port() {
        return server.getAddress().getPort();
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (IllegalArgumentException | JacksonException badInput) {
                String message = badInput instanceof IllegalArgumentException
                        ? badInput.getMessage() : "Request body must match the JSON schema";
                error(exchange, 400, "INVALID_REQUEST", message);
            } catch (MarkingController.QueueFull full) {
                retryLater(exchange, full.getMessage());
            } catch (FlowAlreadyStartedException started) {
                error(exchange, 409, "SESSION_EXISTS", "That session number already has a different first batch");
            } catch (FlowNotFoundException | MarkingController.UnknownGrading missing) {
                error(exchange, 404, "NOT_FOUND", "Session or grading job not found");
            } catch (MarkingController.SessionUnavailable unavailable) {
                error(exchange, 503, "SESSION_UNAVAILABLE", "The session could not be confirmed closed");
            } catch (DexServiceException dexError) {
                LOG.log(System.Logger.Level.WARNING, "Dex request failed with " + dexError.getCode(), dexError);
                exchange.getResponseHeaders().set("Retry-After", "1");
                error(exchange, 503, "TRY_AGAIN", "Dex could not confirm the request. Retry with the same input and key");
            } catch (RuntimeException failure) {
                LOG.log(System.Logger.Level.ERROR, "Request failed", failure);
                error(exchange, 500, "INTERNAL_ERROR", "The application could not complete the request");
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String[] segments = exchange.getRequestURI().getPath().split("/", -1);
        String method = exchange.getRequestMethod();
        if (segments.length == 2 && "sessions".equals(segments[1]) && method.equals("POST")) {
            send(exchange, 202, marking.start(read(exchange, InitialBatch.class)));
            return;
        }
        if (segments.length >= 3 && "sessions".equals(segments[1])) {
            if (segments.length == 3 && method.equals("GET")) {
                send(exchange, 200, marking.session(segments[2]));
                return;
            }
            if (segments.length == 4 && "sheets".equals(segments[3]) && method.equals("POST")) {
                sendAdmission(exchange, marking.add(segments[2], read(exchange, Sheet.class)));
                return;
            }
        }
        if (segments.length >= 3 && "gradings".equals(segments[1])) {
            if (segments.length == 3 && method.equals("GET")) {
                send(exchange, 200, marking.grading(segments[2]));
                return;
            }
            if (segments.length == 4 && "regrade".equals(segments[3]) && method.equals("POST")) {
                String key = exchange.getRequestHeaders().getFirst("Idempotency-Key");
                if (key == null) {
                    key = UUID.randomUUID().toString();
                }
                exchange.getResponseHeaders().set("Idempotency-Key", key);
                sendAdmission(exchange, marking.regrade(segments[2], key));
                return;
            }
        }
        error(exchange, 404, "NOT_FOUND", "Endpoint not found");
    }

    private <T> T read(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (body.length > MAX_BODY_BYTES) {
            throw new IllegalArgumentException("Request body exceeds 2 MiB");
        }
        return json.readValue(body, type);
    }

    private void sendAdmission(HttpExchange exchange, Admission admission) throws IOException {
        switch (admission.status()) {
            case ACCEPTED -> send(exchange, 202, admission);
            case FULL -> retryLater(exchange, "2000 sheets are waiting. Send the sheet again later");
            case CLOSED -> error(exchange, 410, "CLOSED", "The marking session has ended");
            case CONFLICT -> error(exchange, 409, "SHEET_CONFLICT", "That sheet ID has already been used for another candidate");
        }
    }

    private void retryLater(HttpExchange exchange, String message) throws IOException {
        exchange.getResponseHeaders().set("Retry-After", "1");
        error(exchange, 429, "FULL", message);
    }

    private void error(HttpExchange exchange, int status, String code, String message) throws IOException {
        send(exchange, status, new ErrorBody(code, message));
    }

    private void send(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] body = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, body.length);
        exchange.getResponseBody().write(body);
    }

    @Override
    public void close() {
        server.stop(0);
        requests.shutdownNow();
    }
}
