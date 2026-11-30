package shelter;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowInfo;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.exceptions.*;

import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Pattern;

final class ShelterController implements HttpHandler {
    private static final int MAX_BODY = 16 * 1024;
    private static final Pattern NUMBER = Pattern.compile("[A-Za-z0-9][A-Za-z0-9._-]{0,95}");
    private final ObjectMapper json = new ObjectMapper();
    private final Client dex;
    private final AdoptionFlow adoptions;
    private final HomeVisitFlow visits;

    public record DecisionRequest(AdoptionFlow.CounselorDecision decision) {}
    public record RetryRequest(String runId) {}
    public record ApplicationView(AdoptionFlow.State state, String visitRunId) {}
    public record VisitView(String runId, FlowStatus flowStatus, HomeVisitFlow.State state, String retryOf) {}

    ShelterController(Client dex, AdoptionFlow adoptions, HomeVisitFlow visits) {
        this.dex = dex;
        this.adoptions = adoptions;
        this.visits = visits;
    }

    @Override
    public void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            try {
                route(exchange);
            } catch (HttpProblem problem) {
                reply(exchange, problem.status, Map.of("error", problem.getMessage()));
            } catch (IllegalArgumentException | JsonProcessingException invalid) {
                reply(exchange, 400, Map.of("error", "Invalid request body or identifier"));
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                reply(exchange, 404, Map.of("error", "No such application or visit"));
            } catch (FlowAlreadyStartedException conflict) {
                reply(exchange, 409, Map.of("error", "The application or visit number already exists"));
            } catch (DexServiceException failure) {
                System.err.println("Dex request failed: " + failure.getCode() + " " + failure.getSubStatus());
                reply(exchange, 503, Map.of("error", "Dex could not complete the request"));
            } catch (RuntimeException unexpected) {
                unexpected.printStackTrace(System.err);
                reply(exchange, 500, Map.of("error", "Internal error"));
            }
        }
    }

    private void route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getRawPath();
        String method = exchange.getRequestMethod();
        String[] parts = path.split("/", -1);
        if (parts.length == 2 && path.equals("/health") && method.equals("GET")) {
            reply(exchange, 200, Map.of("status", "ready"));
        } else if (parts.length == 2 && method.equals("POST") && parts[1].equals("applications")) {
            var request = body(exchange, AdoptionFlow.Application.class);
            number(request.applicationNumber());
            requireText(request.applicant(), "applicant");
            requireText(request.animal(), "animal");
            String runId = adoptions.start(dex, request, requestId(request));
            reply(exchange, 202, Map.of("runId", runId, "applicationNumber", request.applicationNumber(),
                    "visitNumber", request.visit().visitNumber()));
        } else if (parts.length == 2 && method.equals("POST") && parts[1].equals("visits")) {
            var request = body(exchange, HomeVisitFlow.Visit.class);
            number(request.visitNumber());
            if (request.visitNumber().startsWith(HomeVisitFlow.APPLICATION_VISIT_PREFIX)) {
                throw new HttpProblem(409, "This visit number is assigned by the application flow");
            }
            String runId = visits.start(dex, request, requestId(request), null);
            reply(exchange, 202, Map.of("runId", runId, "visitNumber", request.visitNumber()));
        } else if (parts.length >= 3 && parts.length <= 4 && parts[1].equals("applications")) {
            applicationRoute(exchange, method, number(parts[2]), parts.length == 4 ? parts[3] : "");
        } else if (parts.length >= 3 && parts.length <= 4 && parts[1].equals("visits")) {
            visitRoute(exchange, method, number(parts[2]), parts.length == 4 ? parts[3] : "");
        } else {
            throw new HttpProblem(404, "Unknown route");
        }
    }

    private void applicationRoute(HttpExchange exchange, String method, String number, String action)
            throws IOException {
        String id = AdoptionFlow.id(number);
        if (method.equals("GET") && action.isEmpty()) {
            reply(exchange, 200, application(number));
        } else if (method.equals("POST") && action.equals("withdraw")) {
            AdoptionFlow stub = dex.newRpcStub(AdoptionFlow.class, id);
            AdoptionFlow.Status status;
            try {
                status = retryLock(() -> dex.invokeRPC(stub::withdraw));
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                AdoptionFlow.State current = application(number).state();
                status = current.status();
                if (status != AdoptionFlow.Status.WITHDRAWING && !current.terminal()) {
                    throw new HttpProblem(409, "Application run has closed");
                }
            }
            reply(exchange, status == AdoptionFlow.Status.WITHDRAWING ? 202 : 200, Map.of("status", status));
        } else if (method.equals("POST") && action.equals("decision")) {
            var request = body(exchange, DecisionRequest.class);
            if (request.decision() == null) throw new HttpProblem(400, "decision is required");
            AdoptionFlow stub = dex.newRpcStub(AdoptionFlow.class, id);
            boolean received;
            try {
                received = retryLock(() -> dex.invokeRPC(stub::submitDecision, request.decision()));
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                application(number);
                received = false;
            }
            if (!received) throw new HttpProblem(409, "Application cannot accept this counselor decision");
            reply(exchange, 202, Map.of("received", true));
        } else {
            throw new HttpProblem(404, "Unknown application route");
        }
    }

    private void visitRoute(HttpExchange exchange, String method, String number, String action)
            throws IOException {
        if (method.equals("GET") && action.isEmpty()) {
            reply(exchange, 200, visit(number));
        } else if (method.equals("POST") && action.equals("stop")) {
            VisitView current = visit(number);
            if (current.flowStatus() == FlowStatus.RUNNING) {
                HomeVisitFlow stub = dex.newRpcStub(HomeVisitFlow.class, HomeVisitFlow.id(number), current.runId());
                try {
                    HomeVisitFlow.Status status = retryLock(
                            () -> dex.invokeRPC(stub::stopVisit, HomeVisitFlow.StopReason.STAFF));
                    reply(exchange, status == HomeVisitFlow.Status.STOPPING ? 202 : 200,
                            Map.of("runId", current.runId(), "status", status));
                    return;
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                    VisitView latest = visit(number);
                    if (!current.runId().equals(latest.runId())) {
                        throw new HttpProblem(409, "Visit run changed during stop");
                    }
                    current = latest;
                }
            }
            reply(exchange, 200, current);
        } else if (method.equals("POST") && action.equals("retry")) {
            var request = body(exchange, RetryRequest.class);
            requireText(request.runId(), "runId");
            String runId = retryVisit(number, request.runId());
            reply(exchange, 202, Map.of("runId", runId, "visitNumber", number));
        } else {
            throw new HttpProblem(404, "Unknown visit route");
        }
    }

    private String retryVisit(String number, String previousRun) {
        VisitView current = visit(number);
        if (previousRun.equals(current.retryOf())) return current.runId();
        if (!current.runId().equals(previousRun) || current.flowStatus() == FlowStatus.RUNNING) {
            throw new HttpProblem(409, "Retry requires the latest closed visit run ID");
        }
        if (number.startsWith(HomeVisitFlow.APPLICATION_VISIT_PREFIX)
                && !application(current.state().visit().applicationNumber()).state().terminal()) {
            throw new HttpProblem(409, "Wait until the application closes before retrying its visit");
        }
        return visits.start(dex, current.state().visit(), "retry:" + previousRun, previousRun);
    }

    private ApplicationView application(String number) {
        var attributes = dex.getAttributes(AdoptionFlow.id(number), adoptions.state, adoptions.visitRunId);
        return new ApplicationView(attributes.get(adoptions.state).orElseThrow(),
                attributes.get(adoptions.visitRunId).orElse(null));
    }

    private VisitView visit(String number) {
        String id = HomeVisitFlow.id(number);
        for (int attempt = 0; attempt < 3; attempt++) {
            FlowInfo before = dex.describeFlow(id);
            var values = dex.getAttributes(id, visits.state, visits.retryOf);
            FlowInfo after = dex.describeFlow(id);
            if (before.getRunId().equals(after.getRunId()) && before.getStatus() == after.getStatus()) {
                return new VisitView(after.getRunId(), after.getStatus(),
                        values.get(visits.state).orElseThrow(), values.get(visits.retryOf).orElse(null));
            }
        }
        throw new HttpProblem(409, "Visit changed during read. Please try again.");
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] input = exchange.getRequestBody().readNBytes(MAX_BODY + 1);
        if (input.length > MAX_BODY) throw new HttpProblem(413, "Request body is too large");
        T value = json.readValue(input, type);
        if (value == null) throw new HttpProblem(400, "A JSON object is required");
        return value;
    }

    private String requestId(Object input) throws JsonProcessingException {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(input)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private void reply(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] bytes = json.writeValueAsBytes(value);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    private static String number(String value) {
        if (value == null || !NUMBER.matcher(value).matches()) {
            throw new HttpProblem(400, "Numbers must be 1 to 96 characters and use letters, digits, dots, underscores or hyphens");
        }
        return value;
    }

    private static void requireText(String value, String field) {
        if (value == null || value.isBlank()) throw new HttpProblem(400, field + " is required");
    }

    private static <T> T retryLock(Supplier<T> call) {
        for (int attempt = 0; ; attempt++) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                if (attempt == 8) throw busy;
                try {
                    Thread.sleep(20L * (attempt + 1));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new HttpProblem(503, "Request interrupted while waiting for Dex");
                }
            }
        }
    }

    private static final class HttpProblem extends RuntimeException {
        final int status;

        HttpProblem(int status, String message) {
            super(message);
            this.status = status;
        }
    }
}
