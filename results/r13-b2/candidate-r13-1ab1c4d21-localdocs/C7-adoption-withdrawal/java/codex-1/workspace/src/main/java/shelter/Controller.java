package shelter;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

public final class Controller {
    private record Reply(int status, Object body) {}
    private record Run(String flowId, String runId) {}
    public record VisitRequest(String visitNumber, String applicant, String animal) {}
    public record CounselorDecision(String decision) {}

    private final Client dex;
    private final AdoptionApplicationFlow applications;
    private final VisitJobs visits;
    private final ObjectMapper json;

    private Controller(Client dex, AdoptionApplicationFlow applications, VisitJobs visits, ObjectMapper json) {
        this.dex = dex;
        this.applications = applications;
        this.visits = visits;
        this.json = json;
    }

    public static void main(String[] args) throws Exception {
        String serviceUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (serviceUrl == null || serviceUrl.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL must be set");
        }
        String dexAddress = env("DEX_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(env("PORT", "8080"));
        long pollSeconds = Long.parseLong(env("POLL_SECONDS", "5"));
        if (pollSeconds < 1) throw new IllegalArgumentException("POLL_SECONDS must be at least one second");
        Duration pollInterval = Duration.ofSeconds(pollSeconds);

        ObjectMapper json = new ObjectMapper();
        var visit = new HomeVisitFlow(new VisitService(serviceUrl, json), pollInterval);
        var clientRef = new AtomicReference<Client>();
        var visits = new VisitJobs(clientRef::get, visit);
        var applications = new AdoptionApplicationFlow(visits, pollInterval);
        var registry = new Registry(List.<Flow<?>>of(applications, visit));
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        ExecutorService requests = Executors.newFixedThreadPool(8);

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(env("DEX_CACHE", ".dex/cache"), 64L << 20));
             Client client = new Client(registry, cache, ClientOptions.newBuilder()
                     .serverAddress(dexAddress).objectMapper(json).build());
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress).objectMapper(json)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(24).reservedRpcTasks(4).build())
                     .build())) {
            clientRef.set(client);
            var controller = new Controller(client, applications, visits, json);
            http.setExecutor(requests);
            http.createContext("/", controller::handle);
            var workerResult = new CompletableFuture<Void>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    workerResult.complete(null);
                } catch (Throwable failure) {
                    workerResult.completeExceptionally(failure);
                }
            }, "shelter-worker");
            Thread shutdown = new Thread(() -> {
                http.stop(1);
                requests.shutdown();
                worker.stop();
            }, "shelter-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                http.start();
                System.out.println("Shelter controller listening at http://127.0.0.1:" + http.getAddress().getPort());
                workerResult.get();
            } finally {
                http.stop(0);
                requests.shutdownNow();
                worker.stop();
                workerThread.join();
            }
        } finally {
            http.stop(0);
            requests.shutdownNow();
        }
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Reply reply;
            try {
                reply = route(exchange);
            } catch (JsonProcessingException | IllegalArgumentException badInput) {
                reply = error(400, "Invalid request: " + badInput.getMessage());
            } catch (FlowAlreadyStartedException conflict) {
                reply = error(409, "The number already has a run that conflicts with this request");
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                reply = error(404, "No matching run");
            } catch (DexServiceException unavailable) {
                System.err.println(unavailable);
                reply = error(503, "Dex could not confirm the request");
            } catch (RuntimeException unexpected) {
                unexpected.printStackTrace();
                reply = error(500, "Internal controller error");
            }
            byte[] payload = json.writeValueAsBytes(reply.body());
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(reply.status(), payload.length);
            exchange.getResponseBody().write(payload);
        }
    }

    private Reply route(HttpExchange exchange) throws IOException {
        String[] path = exchange.getRequestURI().getPath().split("/", -1);
        String method = exchange.getRequestMethod();
        if (method.equals("POST") && path.length == 2) {
            return switch (path[1]) {
                case "applications" -> startApplication(exchange);
                case "visits" -> startVisit(exchange);
                default -> error(404, "Unknown endpoint");
            };
        }
        if (path.length == 3 && method.equals("GET")) {
            String number = number(path[2]);
            return switch (path[1]) {
                case "applications" -> new Reply(200, readApplication(number));
                case "visits" -> new Reply(200, visits.read(number, ""));
                default -> error(404, "Unknown endpoint");
            };
        }
        if (path.length == 4 && method.equals("POST")) {
            String number = number(path[2]);
            return switch (path[1]) {
                case "applications" -> applicationAction(exchange, number, path[3]);
                case "visits" -> visitAction(exchange, number, path[3]);
                default -> error(404, "Unknown endpoint");
            };
        }
        return error(404, "Unknown endpoint");
    }

    private Reply startApplication(HttpExchange exchange) throws IOException {
        var input = body(exchange, AdoptionApplicationFlow.Application.class);
        number(input.applicationNumber());
        if (input.applicationNumber().length() > 100) {
            throw new IllegalArgumentException("Application number must be at most 100 characters");
        }
        required(input.applicant(), "applicant");
        required(input.animal(), "animal");
        String flowId = AdoptionApplicationFlow.id(input.applicationNumber());
        String requestId = "application-" + UUID.nameUUIDFromBytes(json.writeValueAsBytes(input));
        String runId = dex.startFlow(applications, flowId, input, applications.options(input, requestId));
        return new Reply(202, new Run(flowId, runId));
    }

    private AdoptionApplicationFlow.State readApplication(String number) {
        return applications.readApplication(dex, AdoptionApplicationFlow.id(number));
    }

    private Reply applicationAction(HttpExchange exchange, String number, String action) throws IOException {
        AdoptionApplicationFlow stub = dex.newRpcStub(AdoptionApplicationFlow.class, AdoptionApplicationFlow.id(number));
        AdoptionApplicationFlow.Receipt receipt;
        try {
            switch (action) {
                case "withdraw" -> receipt = retryLockConflict(() -> dex.invokeRPC(stub::withdraw));
                case "decision" -> {
                    String value = required(body(exchange, CounselorDecision.class).decision(), "decision");
                    var decision = AdoptionApplicationFlow.Decision.valueOf(value.toUpperCase(Locale.ROOT));
                    receipt = retryLockConflict(() -> dex.invokeRPC(stub::submitDecision, decision));
                }
                default -> { return error(404, "Unknown application action"); }
            }
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            if (!readApplication(number).progress().status().finished()) throw closed;
            receipt = AdoptionApplicationFlow.Receipt.ALREADY_CLOSED;
        }
        int status = switch (receipt) {
            case ACCEPTED -> 202;
            case ALREADY_CLOSED -> action.equals("withdraw") ? 200 : 409;
            case ALREADY_RECEIVED, NOT_IN_REVIEW -> 409;
        };
        return new Reply(status, Map.of("receipt", receipt));
    }

    private Reply startVisit(HttpExchange exchange) throws IOException {
        var request = body(exchange, VisitRequest.class);
        String number = number(request.visitNumber());
        if (number.startsWith("adoption-")) {
            throw new IllegalArgumentException("The adoption- prefix is reserved for application visits");
        }
        var visit = new HomeVisitFlow.Visit(number, null, request.applicant(), request.animal());
        String requestId = "partner-" + UUID.nameUUIDFromBytes(json.writeValueAsBytes(visit));
        return new Reply(202, new Run(VisitJobs.id(number), visits.start(visit, requestId, false)));
    }

    private Reply visitAction(HttpExchange exchange, String number, String action) {
        switch (action) {
            case "stop" -> {
                var current = visits.read(number, "");
                var stage = retryLockConflict(() -> visits.stop(number, current.runId()));
                return new Reply(stage.finished() ? 200 : 202, Map.of("status", stage));
            }
            case "retry" -> {
                var current = visits.read(number, "");
                String requestId = exchange.getRequestHeaders().getFirst("Idempotency-Key");
                if (requestId == null) requestId = UUID.randomUUID().toString();
                if (requestId.isBlank() || requestId.length() > 100) {
                    throw new IllegalArgumentException("Invalid Idempotency-Key");
                }
                String runId = visits.start(current.visit(), "staff-retry-" + requestId, true);
                return new Reply(202, new Run(VisitJobs.id(number), runId));
            }
            default -> { return error(404, "Unknown visit action"); }
        }
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] input = exchange.getRequestBody().readNBytes(16_385);
        if (input.length > 16_384) throw new IllegalArgumentException("Request body is too large");
        T value = json.readValue(input, type);
        if (value == null) throw new IllegalArgumentException("A JSON object is required");
        return value;
    }

    private static <T> T retryLockConflict(Supplier<T> call) {
        for (int attempt = 0; ; attempt++) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                if (attempt == 12) throw busy;
                try {
                    Thread.sleep(Math.min(10L << attempt, 100L));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw busy;
                }
            }
        }
    }

    private static String number(String number) {
        if (number == null || !number.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,119}")) {
            throw new IllegalArgumentException("Number must contain 1–120 letters, digits, dots, underscores or hyphens");
        }
        return number;
    }

    private static String required(String value, String field) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(field + " is required");
        return value;
    }

    private static String env(String key, String fallback) {
        return System.getenv().getOrDefault(key, fallback);
    }

    private static Reply error(int status, String message) {
        return new Reply(status, Map.of("error", message));
    }
}
