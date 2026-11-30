package exam;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;

import static exam.MarkingModel.*;

public final class MarkingController {
    private static final int MAX_BODY_BYTES = 4 * 1024 * 1024;
    private static final Duration MUTATION_RETRY = Duration.ofSeconds(5);
    private static final ObjectMapper JSON = new ObjectMapper().findAndRegisterModules();

    private final Client client;
    private final MarkingSession session;
    private final GradingJob grading;

    private MarkingController(Client client, MarkingSession session, GradingJob grading) {
        this.client = client;
        this.session = session;
        this.grading = grading;
    }

    public record FirstBatch(List<Sheet> sheets) {}

    public record Regrade(String runId) {}

    public record SessionStarted(String sessionNumber, String runId, List<String> gradingNumbers) {}

    public record GradingStatus(Job job, String runId, FlowStatus status, GradingJob.Outcome outcome) {}

    private record Response(int code, Object body) {}

    public static void main(String[] args) throws Exception {
        String scoringUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (scoringUrl == null || scoringUrl.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL is required");
        }
        var env = System.getenv();
        var dexAddress = env.getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        var cacheDir = env.getOrDefault("DEX_CACHE_DIR", "target/blob-cache");
        int port = Integer.parseInt(env.getOrDefault("PORT", "8080"));

        var clientReady = new CompletableFuture<Client>();
        var grading = new GradingJob(new ScoringService(scoringUrl, JSON));
        var session = new MarkingSession(clientReady::join, grading);
        var registry = new Registry(List.<Flow<?>>of(session, grading));

        var exit = new CompletableFuture<Void>();
        var cleanupDone = new CountDownLatch(1);
        var shutdown = Thread.ofPlatform().unstarted(() -> {
            exit.complete(null);
            try {
                cleanupDone.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        });
        var runtime = Runtime.getRuntime();
        runtime.addShutdownHook(shutdown);
        try (var cache = BlobCache.open(new BlobCacheConfig(cacheDir, 256L * 1024 * 1024));
             var client = new Client(registry, cache, new ClientOptions(dexAddress))) {
            clientReady.complete(client);
            var worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                    .serverAddress(dexAddress)
                    .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).reservedRpcTasks(4).build())
                    .build());
            var workerThread = Thread.ofPlatform().name("dex-worker").start(() -> {
                try {
                    worker.start();
                    exit.complete(null);
                } catch (Throwable failure) {
                    exit.completeExceptionally(failure);
                }
            });
            var httpExecutor = Executors.newVirtualThreadPerTaskExecutor();
            HttpServer server = null;
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 64);
                var controller = new MarkingController(client, session, grading);
                server.createContext("/", controller::handle);
                server.setExecutor(httpExecutor);
                server.start();
                System.out.println("Controller listening on http://127.0.0.1:" + server.getAddress().getPort());
                exit.get();
            } finally {
                if (server != null) {
                    server.stop(1);
                }
                httpExecutor.shutdownNow();
                worker.close();
                workerThread.join();
            }
        } finally {
            cleanupDone.countDown();
            try {
                runtime.removeShutdownHook(shutdown);
            } catch (IllegalStateException shuttingDown) {
                // The JVM has already started the hook.
            }
        }
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Response response;
            try {
                response = route(exchange);
            } catch (Problem problem) {
                response = new Response(problem.code, Map.of("error", problem.getMessage()));
            } catch (JsonProcessingException invalidJson) {
                response = new Response(400, Map.of("error", "Malformed JSON request"));
            } catch (FlowNotFoundException missing) {
                response = new Response(404, Map.of("error", "No such session or grading job"));
            } catch (DexServiceException failure) {
                System.err.println("Dex " + failure.getCode() + " " + failure.getSubStatus());
                response = new Response(503, Map.of("error", "Dex request could not be confirmed. Retry the same request."));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                response = new Response(503, Map.of("error", "Request interrupted. Retry the same request."));
            } catch (RuntimeException failure) {
                failure.printStackTrace(System.err);
                response = new Response(500, Map.of("error", "Internal controller error"));
            }
            var body = JSON.writeValueAsBytes(response.body());
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            if (response.code() == 429 || response.code() == 503) {
                exchange.getResponseHeaders().set("Retry-After", "1");
            }
            exchange.sendResponseHeaders(response.code(), body.length);
            exchange.getResponseBody().write(body);
        }
    }

    private Response route(HttpExchange exchange) throws IOException, InterruptedException {
        var parts = exchange.getRequestURI().getPath().split("/", -1);
        var method = exchange.getRequestMethod();
        if (parts.length >= 3 && parts[1].equals("sessions")) {
            var number = parts[2];
            if (!number.matches("[A-Za-z0-9_.-]{1,128}")) {
                throw new Problem(400, "Invalid session number");
            }
            if (parts.length == 3) {
                return switch (method) {
                    case "GET" -> new Response(200, sessionStatus(sessionId(number)));
                    case "POST" -> startSession(number, read(exchange, FirstBatch.class));
                    default -> throw new Problem(405, "Use GET or POST");
                };
            }
            if (parts.length == 4 && parts[3].equals("sheets")) {
                if (!method.equals("POST")) {
                    throw new Problem(405, "Use POST");
                }
                var job = Job.initial(number, validateSheet(read(exchange, Sheet.class)));
                try {
                    return admissionResponse(admit(sessionId(number), job));
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                    sessionStatus(sessionId(number));
                    throw new Problem(410, "The marking session has ended");
                }
            }
        }
        if (parts.length >= 3 && parts[1].equals("gradings")) {
            var number = parts[2];
            if (!number.matches("[a-f0-9]{64}")) {
                throw new Problem(400, "Invalid grading number");
            }
            if (parts.length == 3 && method.equals("GET")) {
                return new Response(200, gradingStatus(number));
            }
            if (parts.length == 4 && parts[3].equals("regrade") && method.equals("POST")) {
                return regrade(number, read(exchange, Regrade.class));
            }
        }
        throw new Problem(404, "Unknown endpoint");
    }

    private Response startSession(String number, FirstBatch batch) throws JsonProcessingException {
        if (batch == null || batch.sheets() == null || batch.sheets().isEmpty()) {
            throw new Problem(400, "Provide at least one sheet");
        }
        if (batch.sheets().size() > MarkingSession.MAX_GRADING + MarkingSession.MAX_WAITING) {
            throw new Problem(400, "First batch can contain at most 2010 sheets");
        }
        var jobs = new ArrayList<Job>();
        var sheets = new HashSet<String>();
        for (var sheet : batch.sheets()) {
            validateSheet(sheet);
            if (!sheets.add(sheet.sheetId())) {
                throw new Problem(400, "A sheet ID occurs twice in the first batch");
            }
            jobs.add(Job.initial(number, sheet));
        }
        var requestId = digest(JSON.writeValueAsString(batch));
        try {
            var runId = startQueue(sessionId(number), jobs, requestId, IdReusePolicy.DISALLOW);
            return new Response(202, new SessionStarted(number, runId, jobs.stream().map(Job::gradingNumber).toList()));
        } catch (FlowAlreadyStartedException exists) {
            throw new Problem(409, "That session number has already been used");
        }
    }

    private String startQueue(String id, List<Job> jobs, String requestId, IdReusePolicy reuse) {
        var slots = jobs.subList(0, Math.min(MarkingSession.MAX_GRADING, jobs.size())).toArray(Job[]::new);
        return client.startFlow(session, id, slots, session.initialState(jobs, requestId, reuse));
    }

    private SessionStatus sessionStatus(String id) {
        return client.getAttributes(id, session.status).get(session.status).orElseThrow();
    }

    private Admission admit(String flowId, Job job) throws InterruptedException {
        var stub = client.newRpcStub(MarkingSession.class, flowId);
        var options = RPCInvokeOptions.newBuilder()
                .addLoadAttributeMapInstance(session.receipts, job.receiptKey()).build();
        long deadline = System.nanoTime() + MUTATION_RETRY.toNanos();
        do {
            try {
                return client.invokeRPC(stub::admit, job, options);
            } catch (RpcLockConflictException locked) {
                // Admission and a short session-state commit can race.
            }
            Thread.sleep(ThreadLocalRandom.current().nextInt(15, 65));
        } while (System.nanoTime() < deadline);
        throw new Problem(503, "Session is busy recording progress. Retry the same request.");
    }

    private static Response admissionResponse(Admission admission) {
        return switch (admission.status()) {
            case ACCEPTED -> new Response(202, admission);
            case RETRY_LATER -> new Response(429, admission);
            case SHEET_CONFLICT -> throw new Problem(409, "That sheet ID was submitted for a different candidate");
        };
    }

    private GradingStatus gradingStatus(String number) {
        var id = gradingId(number);
        for (int attempt = 0; attempt < 3; attempt++) {
            var before = client.describeFlow(id);
            var values = client.getAttributes(id, grading.job, grading.outcome);
            var after = client.describeFlow(id);
            if (before.getRunId().equals(after.getRunId()) && before.getStatus() == after.getStatus()) {
                return new GradingStatus(values.get(grading.job).orElseThrow(), after.getRunId(), after.getStatus(),
                        values.get(grading.outcome).orElse(null));
            }
        }
        throw new Problem(503, "Grading state changed during lookup. Retry the request.");
    }

    private Response regrade(String number, Regrade request) throws InterruptedException {
        if (request == null || request.runId() == null || request.runId().isBlank()) {
            throw new Problem(400, "Provide the runId from the grading lookup");
        }
        var current = gradingStatus(number);
        if (request.runId().equals(current.job().previousRunId())) {
            return admissionResponse(new Admission(AdmissionStatus.ACCEPTED, number));
        }
        if (!current.runId().equals(request.runId()) || current.status() == FlowStatus.RUNNING) {
            throw new Problem(409, "Regrade requires the latest finished grading run");
        }

        var work = current.job().regrade(current.runId());
        var original = sessionId(work.sessionNumber());
        try {
            return admissionResponse(admit(original, work));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            if (!sessionStatus(original).ended()) {
                throw new Problem(503, "Original session is unavailable. Retry the same request.");
            }
        }

        var id = regradeQueueId(work.sessionNumber());
        long deadline = System.nanoTime() + MUTATION_RETRY.toNanos();
        do {
            try {
                return admissionResponse(admit(id, work));
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException inactive) {
                try {
                    startQueue(id, List.of(work), work.receiptKey(), IdReusePolicy.ALLOW_IF_NOT_RUNNING);
                    return admissionResponse(new Admission(AdmissionStatus.ACCEPTED, number));
                } catch (FlowAlreadyStartedException raced) {
                    Thread.sleep(ThreadLocalRandom.current().nextInt(15, 65));
                }
            }
        } while (System.nanoTime() < deadline);
        throw new Problem(503, "Regrade queue is busy. Retry the same request.");
    }

    private static Sheet validateSheet(Sheet sheet) {
        if (sheet == null || !validText(sheet.sheetId()) || !validText(sheet.candidateNumber())) {
            throw new Problem(400, "Each sheet needs a sheetId and candidateNumber of 1 to 128 characters");
        }
        return sheet;
    }

    private static boolean validText(String value) {
        return value != null && !value.isBlank() && value.length() <= 128;
    }

    private static <T> T read(HttpExchange exchange, Class<T> type) throws IOException {
        var bytes = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (bytes.length > MAX_BODY_BYTES) {
            throw new Problem(413, "Request body is too large");
        }
        return JSON.readValue(bytes, type);
    }

    private static final class Problem extends RuntimeException {
        private final int code;

        private Problem(int code, String message) {
            super(message);
            this.code = code;
        }
    }
}
