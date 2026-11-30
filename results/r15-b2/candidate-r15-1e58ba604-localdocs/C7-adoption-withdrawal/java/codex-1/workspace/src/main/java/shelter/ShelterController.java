package shelter;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;

public final class ShelterController {
    private record CounselorInput(AdoptionApplicationFlow.Decision decision) {}
    private record RetryInput(String requestId) {}
    private record ApplicationView(AdoptionApplicationFlow.Application application,
                                   String visitNumber, String visitRunId,
                                   AdoptionApplicationFlow.State state) {}
    private record VisitView(String runId, HomeVisitFlow.Visit visit, HomeVisitFlow.State state) {}
    private record Response(int status, Object body) {}

    private final ObjectMapper json;
    private final Client client;
    private final AdoptionApplicationFlow applications;
    private final VisitRuns visits;

    private ShelterController(ObjectMapper json, Client client, AdoptionApplicationFlow applications, VisitRuns visits) {
        this.json = json;
        this.client = client;
        this.applications = applications;
        this.visits = visits;
    }

    public static void main(String[] args) throws Exception {
        ObjectMapper json = new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        int port = Integer.parseInt(environment("PORT", "8080"));
        String dexAddress = environment("DEX_ADDRESS", "127.0.0.1:8801");
        Duration pollInterval = Duration.ofSeconds(Long.parseLong(environment("VISIT_POLL_SECONDS", "30")));
        if (pollInterval.isZero() || pollInterval.isNegative()) {
            throw new IllegalArgumentException("VISIT_POLL_SECONDS must be positive");
        }
        var service = new VisitService(System.getenv("DEX_TEST_SERVICES_URL"), json);
        var homeVisit = new HomeVisitFlow(service, pollInterval);
        var clientRef = new AtomicReference<Client>();
        var visits = new VisitRuns(homeVisit, clientRef::get);
        var applications = new AdoptionApplicationFlow(visits);
        var registry = new Registry(List.of(homeVisit, applications));

        var shutdown = new CountDownLatch(1);
        try (var cache = BlobCache.open(new BlobCacheConfig(environment("DEX_CACHE_DIR", ".dex-cache"), 1L << 28));
             var client = new Client(registry, cache, new ClientOptions(dexAddress));
             var worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).reservedRpcTasks(4).build())
                     .build())) {
            clientRef.set(client);
            var workerFailure = new AtomicReference<Throwable>();
            var workerThread = new Thread(() -> {
                try {
                    worker.start();
                } catch (Throwable failure) {
                    workerFailure.set(failure);
                }
            }, "dex-worker");
            workerThread.start();
            try {
                // Poll registration in bounded increments so worker startup exceptions surface promptly.
                for (int attempt = 0; ; attempt++) {
                    if (workerFailure.get() != null) {
                        throw new IllegalStateException("Dex worker failed", workerFailure.get());
                    }
                    try {
                        worker.waitPullRegistered(Duration.ofSeconds(1));
                        break;
                    } catch (java.util.concurrent.TimeoutException waiting) {
                        if (attempt == 29) throw waiting;
                    }
                }
                var controller = new ShelterController(json, client, applications, visits);
                HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
                var requests = Executors.newFixedThreadPool(16);
                server.setExecutor(requests);
                server.createContext("/", controller::handle);
                Runtime.getRuntime().addShutdownHook(new Thread(() -> {
                    server.stop(1);
                    requests.shutdownNow();
                    worker.close();
                    try {
                        shutdown.await();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }, "shutdown"));
                server.start();
                System.out.println("Shelter controller ready at http://127.0.0.1:" + server.getAddress().getPort());
                try {
                    workerThread.join();
                } finally {
                    server.stop(0);
                    requests.shutdownNow();
                }
                if (workerFailure.get() != null) {
                    throw new IllegalStateException("Dex worker failed", workerFailure.get());
                }
            } finally {
                worker.close();
                workerThread.join();
            }
        } finally {
            shutdown.countDown();
        }
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Response response;
            try {
                response = route(exchange);
            } catch (BadRequest | JsonProcessingException malformed) {
                response = error(400, malformed instanceof BadRequest ? malformed.getMessage() : "Invalid JSON");
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                response = error(404, "No such application or visit run");
            } catch (FlowAlreadyStartedException conflict) {
                response = error(409, "Number is already in use or the visit is still running");
            } catch (DexServiceException failure) {
                System.err.println("Dex request failed: " + failure.getCode() + " / " + failure.getSubStatus());
                response = error(503, "Dex could not confirm the request. Read state or retry the action.");
            } catch (RuntimeException failure) {
                failure.printStackTrace(System.err);
                response = error(500, "Internal error");
            }
            byte[] payload = json.writeValueAsBytes(response.body());
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(response.status(), payload.length);
            exchange.getResponseBody().write(payload);
        }
    }

    private Response route(HttpExchange exchange) throws IOException {
        String[] path = exchange.getRequestURI().getPath().split("/", -1);
        String method = exchange.getRequestMethod();
        if (path.length == 2 && path[1].equals("health") && method.equals("GET")) {
            return new Response(200, Map.of("status", "ready"));
        }
        if (path.length < 2 || path.length > 4) return error(404, "Unknown route");
        return switch (path[1]) {
            case "applications" -> applicationRoute(exchange, path, method);
            case "home-visits" -> visitRoute(exchange, path, method);
            default -> error(404, "Unknown route");
        };
    }

    private Response applicationRoute(HttpExchange exchange, String[] path, String method) throws IOException {
        if (path.length == 2 && method.equals("POST")) {
            var input = body(exchange, AdoptionApplicationFlow.Application.class);
            String id = applicationId(number(input.applicationNumber()));
            required(input.applicant(), "applicant");
            required(input.animal(), "animal");
            String runId = client.startFlow(applications, id, input,
                    applications.startOptions(input, requestId("application", input)));
            return new Response(202, Map.of("flowId", id, "runId", runId,
                    "applicationNumber", input.applicationNumber(), "visitNumber", input.visit().visitNumber()));
        }
        if (path.length < 3) return error(404, "Unknown route");
        String id = applicationId(number(path[2]));
        if (path.length == 3 && method.equals("GET")) return new Response(200, applicationView(id));
        if (path.length != 4 || !method.equals("POST")) return error(404, "Unknown route");

        var stub = client.newRpcStub(AdoptionApplicationFlow.class, id);
        AdoptionApplicationFlow.Action action;
        try {
            action = switch (path[3]) {
                case "withdraw" -> retryLock(() -> client.invokeRPC(stub::withdraw));
                case "decision" -> {
                    var decision = body(exchange, CounselorInput.class).decision();
                    if (decision == null) throw new BadRequest("decision is required");
                    yield retryLock(() -> client.invokeRPC(stub::decide, decision));
                }
                default -> null;
            };
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            var phase = applicationView(id).state().phase();
            action = switch (phase) {
                case APPROVED, DECLINED -> AdoptionApplicationFlow.Action.ALREADY_DECIDED;
                case WITHDRAWN -> AdoptionApplicationFlow.Action.WITHDRAWN;
                default -> throw closed;
            };
        }
        if (action == null) return error(404, "Unknown route");
        if (action == AdoptionApplicationFlow.Action.ACCEPTED && path[3].equals("decision")) {
            return settledCounselorResponse(id);
        }
        int status = switch (action) {
            case ACCEPTED -> 202;
            case WITHDRAWN, ALREADY_DECIDED -> path[3].equals("withdraw") ? 200 : 409;
            case TOO_EARLY, CONFLICT -> 409;
        };
        return new Response(status, Map.of("action", action));
    }

    private Response settledCounselorResponse(String id) {
        try {
            client.waitForFlow(id, Duration.ofSeconds(8));
        } catch (LongPollTimeoutException stillSettling) {
            // A caller can read the current phase if the Worker has not settled the decision yet.
        }
        var phase = applicationView(id).state().phase();
        return switch (phase) {
            case APPROVED, DECLINED -> new Response(200,
                    Map.of("action", AdoptionApplicationFlow.Action.ACCEPTED, "phase", phase));
            case WITHDRAWN -> new Response(409,
                    Map.of("action", AdoptionApplicationFlow.Action.WITHDRAWN, "phase", phase));
            default -> new Response(202,
                    Map.of("action", AdoptionApplicationFlow.Action.ACCEPTED, "phase", phase));
        };
    }

    private Response visitRoute(HttpExchange exchange, String[] path, String method) throws IOException {
        if (path.length == 2 && method.equals("POST")) {
            var input = body(exchange, HomeVisitFlow.Visit.class);
            number(input.visitNumber());
            var claim = visits.start(input, requestId("visit", input), IdReusePolicy.DISALLOW);
            return new Response(202, claim);
        }
        if (path.length < 3) return error(404, "Unknown route");
        String number = number(path[2]);
        if (path.length == 3 && method.equals("GET")) {
            var claim = visits.latest(number);
            var snapshot = visits.snapshot(claim);
            return new Response(200, new VisitView(claim.runId(), snapshot.visit(), snapshot.state()));
        }
        if (path.length != 4 || !method.equals("POST")) return error(404, "Unknown route");
        return switch (path[3]) {
            case "stop" -> {
                var claim = visits.latest(number);
                var state = retryLock(() -> visits.requestStop(claim));
                yield new Response(state.phase() == HomeVisitFlow.Phase.STOPPING ? 202 : 200, state);
            }
            case "retry" -> {
                String retryId = required(body(exchange, RetryInput.class).requestId(), "requestId");
                var previous = visits.snapshot(visits.latest(number));
                var claim = visits.start(previous.visit(), requestId("retry", retryId), IdReusePolicy.ALLOW_IF_NOT_RUNNING);
                yield new Response(202, claim);
            }
            default -> error(404, "Unknown route");
        };
    }

    private ApplicationView applicationView(String id) {
        var values = client.getAttributes(id, applications.application, applications.state, applications.visit);
        var application = values.get(applications.application).orElseThrow();
        var claim = values.get(applications.visit).orElse(null);
        return new ApplicationView(application, application.visit().visitNumber(), claim == null ? null : claim.runId(),
                values.get(applications.state).orElseThrow());
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(16_385);
        if (bytes.length > 16_384) throw new BadRequest("Request body is too large");
        T value = json.readValue(bytes, type);
        if (value == null) throw new BadRequest("A JSON object is required");
        return value;
    }

    private String requestId(String purpose, Object input) throws JsonProcessingException {
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            digest.update(purpose.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest.digest(json.writeValueAsBytes(input)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private static <T> T retryLock(Supplier<T> call) {
        for (int attempt = 0; ; attempt++) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                if (attempt == 19) throw busy;
                try {
                    TimeUnit.MILLISECONDS.sleep(20L * (attempt + 1));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw busy;
                }
            }
        }
    }

    private static String applicationId(String number) {
        if (number.length() > 80) throw new BadRequest("Application numbers may have up to 80 characters");
        return "adoption-" + number;
    }

    private static String number(String number) {
        if (number == null || !number.matches("[A-Za-z0-9][A-Za-z0-9_.-]{0,82}")) {
            throw new BadRequest("Use 1 to 83 letters, digits, dots, underscores, or hyphens, starting with a letter or digit");
        }
        return number;
    }

    private static String required(String value, String field) {
        if (value == null || value.isBlank()) throw new BadRequest(field + " is required");
        return value;
    }

    private static String environment(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }

    private static Response error(int status, String message) {
        return new Response(status, Map.of("error", message));
    }

    private static final class BadRequest extends RuntimeException {
        BadRequest(String message) { super(message); }
    }
}
