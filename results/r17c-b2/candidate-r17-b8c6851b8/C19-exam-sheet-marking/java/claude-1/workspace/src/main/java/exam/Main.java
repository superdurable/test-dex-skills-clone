package exam;

import io.superdurable.dex.*;
import exam.Models.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Minimal controller (HTTP/JSON):
 *   POST /sessions                         {"sessionNumber","sheets":[{"sheetId","candidateNumber"}]}  start a session
 *   POST /sessions/{n}/sheets              {"sheets":[...]}   stations send sheets (200, or 409 ended, 429 some FULL)
 *   GET  /sessions/{n}                     graded / grading / waiting counts
 *   GET  /gradings/{gradingNumber}         look up one grading job
 *   POST /gradings/{gradingNumber}/regrade marker regrades a finished sheet
 *   GET  /health
 */
public final class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_SERVER_ADDRESS", "localhost:8080");
        String scoring = System.getenv("DEX_TEST_SERVICES_URL");
        if (scoring == null || scoring.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        int port = Integer.parseInt(env("PORT", "8090"));
        String cache = env("BLOB_CACHE_DIR", Files.createTempDirectory("exam-blobcache").toString());

        AtomicReference<Client> clientRef = new AtomicReference<>();
        GradingFlow grading = new GradingFlow(scoring);
        SessionFlow session = new SessionFlow(clientRef::get, grading);
        Registry registry = new Registry(List.<Flow<?>>of(session, grading));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(64).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(dex));
        clientRef.set(client);

        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
            }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        Controller controller = new Controller(client, session, grading);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/", controller::handle);
        server.setExecutor(java.util.concurrent.Executors.newFixedThreadPool(16));
        server.start();
        System.out.println("marking sessions controller listening on 127.0.0.1:" + port);

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                worker.close();
                workerThread.join();
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            client.close();
            blobCache.close();
        }));
        workerResult.join();
    }

    static String env(String key, String fallback) {
        String v = System.getenv(key);
        return v == null || v.isBlank() ? fallback : v;
    }

    record Reply(int status, Object body) {}

    static final class Controller {
        private final Client client;
        private final SessionFlow sessionFlow;
        private final GradingFlow gradingFlow;

        Controller(Client client, SessionFlow sessionFlow, GradingFlow gradingFlow) {
            this.client = client;
            this.sessionFlow = sessionFlow;
            this.gradingFlow = gradingFlow;
        }

        void handle(HttpExchange ex) throws IOException {
            Reply reply;
            try {
                reply = route(ex.getRequestMethod(), ex.getRequestURI().getPath(),
                        new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            } catch (Exception e) {
                reply = new Reply(500, Map.of("error", String.valueOf(e)));
            }
            byte[] out = JSON.writeValueAsBytes(reply.body());
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(reply.status(), out.length);
            ex.getResponseBody().write(out);
            ex.close();
        }

        Reply route(String method, String path, String body) throws Exception {
            String[] p = path.replaceAll("^/+|/+$", "").split("/");
            if (p.length == 1 && p[0].equals("health")) return new Reply(200, Map.of("ok", true));
            if (p[0].equals("sessions")) {
                if (p.length == 1 && method.equals("POST")) return startSession(body);
                if (p.length == 2 && method.equals("GET")) return summary(p[1]);
                if (p.length == 3 && p[2].equals("sheets") && method.equals("POST")) return submit(p[1], body);
            }
            if (p[0].equals("gradings") && p.length >= 2) {
                if (p.length == 2 && method.equals("GET")) return grading(p[1]);
                if (p.length == 3 && p[2].equals("regrade") && method.equals("POST")) return regrade(p[1]);
            }
            return new Reply(404, Map.of("error", "unknown route"));
        }

        static String flowId(String sessionNumber) {
            return "session-" + sessionNumber;
        }

        private Reply startSession(String body) throws Exception {
            SessionStart in = JSON.readValue(body, SessionStart.class);
            if (in.sessionNumber() == null || in.sessionNumber().isBlank() || in.sessionNumber().contains("/")) {
                return new Reply(400, Map.of("error", "sessionNumber required"));
            }
            List<Sheet> sheets = in.sheets() == null ? List.of() : in.sheets();
            if (sheets.isEmpty()) return new Reply(400, Map.of("error", "a session starts with a first batch of sheets"));
            if (sheets.size() > SessionFlow.MAX_CONCURRENT + SessionFlow.MAX_WAITING) {
                return new Reply(429, Map.of("error", "first batch too large; send fewer than "
                        + (SessionFlow.MAX_CONCURRENT + SessionFlow.MAX_WAITING + 1) + " sheets and the rest later"));
            }
            for (Sheet s : sheets) {
                if (s.sheetId() == null || s.sheetId().isBlank() || s.candidateNumber() == null) {
                    return new Reply(400, Map.of("error", "every sheet needs sheetId and candidateNumber"));
                }
            }
            try {
                String runId = client.startFlow(sessionFlow, flowId(in.sessionNumber()),
                        new SessionStart(in.sessionNumber(), sheets), StartFlowOptions.newBuilder()
                                .requestId("start-session-" + in.sessionNumber())
                                .ignoreAlreadyStarted(true)
                                .build());
                return new Reply(201, Map.of("sessionNumber", in.sessionNumber(), "runId", runId));
            } catch (io.superdurable.dex.exceptions.FlowAlreadyStartedException e) {
                return new Reply(409, Map.of("error", "session number already used"));
            }
        }

        private Reply submit(String sessionNumber, String body) throws Exception {
            List<Sheet> sheets = JSON.readValue(body, SheetsBody.class).sheets();
            if (sheets == null || sheets.isEmpty()) return new Reply(400, Map.of("error", "sheets required"));
            SessionFlow stub = client.newRpcStub(SessionFlow.class, flowId(sessionNumber));
            SubmitResult result;
            try {
                result = client.invokeRPC(stub::submitSheets, new Models.SheetBatch(sheets));
            } catch (io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException
                     | io.superdurable.dex.exceptions.FlowClosingException closed) {
                return ended(sessionNumber);
            } catch (io.superdurable.dex.exceptions.RpcLockConflictException busy) {
                return new Reply(503, Map.of("error", "busy, send again later"));
            } catch (io.superdurable.dex.exceptions.RequestTimeoutException unknown) {
                return new Reply(503, Map.of("error", "outcome unknown, send again (duplicates are ignored)"));
            }
            if (result.ended()) return ended(sessionNumber);
            boolean anyFull = result.results().stream().anyMatch(r -> r.result().equals("FULL"));
            return new Reply(anyFull ? 429 : 200, Map.of("results", result.results(),
                    "sendAgainLater", anyFull));
        }

        private Reply ended(String sessionNumber) {
            try {
                client.describeFlow(flowId(sessionNumber));
                return new Reply(409, Map.of("error", "session has ended; sheet refused", "ended", true));
            } catch (io.superdurable.dex.exceptions.FlowNotFoundException e) {
                return new Reply(404, Map.of("error", "unknown session"));
            }
        }

        private Reply summary(String sessionNumber) {
            try {
                SessionState s = client.getAttributes(flowId(sessionNumber), sessionFlow.state)
                        .get(sessionFlow.state).orElse(null);
                if (s == null) return new Reply(404, Map.of("error", "unknown session"));
                return new Reply(200, new SessionSummary(s.sessionNumber, s.status, s.graded, s.active,
                        s.waiting.size(), s.failed));
            } catch (io.superdurable.dex.exceptions.FlowNotFoundException e) {
                return new Reply(404, Map.of("error", "unknown session"));
            }
        }

        private Reply grading(String number) {
            try {
                FlowInfo info = client.describeFlow(number);
                AttributeValues v = client.getAttributes(number, gradingFlow.score, gradingFlow.gradingStatus);
                Map<String, Object> out = new java.util.LinkedHashMap<>();
                out.put("gradingNumber", number);
                out.put("runId", info.getRunId());
                out.put("flowStatus", info.getStatus().name());
                out.put("status", v.get(gradingFlow.gradingStatus).orElse(null));
                out.put("score", v.get(gradingFlow.score).orElse(null));
                return new Reply(200, out);
            } catch (io.superdurable.dex.exceptions.FlowNotFoundException e) {
                return new Reply(404, Map.of("error", "unknown grading number"));
            }
        }

        private Reply regrade(String number) {
            try {
                GradingInput input = client.getAttributes(number, gradingFlow.gradingInput)
                        .get(gradingFlow.gradingInput).orElse(null);
                if (input == null) return new Reply(404, Map.of("error", "unknown grading number"));
                String runId = client.startFlow(gradingFlow, number, input, StartFlowOptions.newBuilder()
                        .requestId("regrade-" + java.util.UUID.randomUUID())
                        .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                        .timeout(Duration.ofHours(12))
                        .timeoutPolicy(FlowTimeoutPolicy.FAIL)
                        .addAttribute(gradingFlow.gradingInput, input)
                        .build());
                return new Reply(201, Map.of("gradingNumber", number, "runId", runId));
            } catch (io.superdurable.dex.exceptions.FlowNotFoundException e) {
                return new Reply(404, Map.of("error", "unknown grading number"));
            } catch (io.superdurable.dex.exceptions.FlowAlreadyStartedException e) {
                return new Reply(409, Map.of("error", "grading is still running"));
            }
        }
    }

    public record SheetsBody(List<Sheet> sheets) {}
}
