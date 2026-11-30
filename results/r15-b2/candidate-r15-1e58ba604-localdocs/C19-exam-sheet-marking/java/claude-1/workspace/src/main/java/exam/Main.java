package exam;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import exam.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Worker + Client + small HTTP API.
 *   POST /sessions                       {"sessionNumber":"S1","sheets":[{"sheetId","candidateNumber"}]}
 *   POST /sessions/{n}/sheets            one sheet {"sheetId","candidateNumber"} or {"sheets":[...]}
 *   GET  /sessions/{n}                   counts: graded / grading / waiting (+ failed, total, state)
 *   GET  /gradings/{gradingNumber}       one grading job
 * Env: DEX_SERVER_ADDRESS (127.0.0.1:8801), DEX_TEST_SERVICES_URL, PORT (8080), CACHE_DIR.
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String server = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String scoring = System.getenv("DEX_TEST_SERVICES_URL");
        if (scoring == null || scoring.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        int port = Integer.parseInt(env("PORT", "8080"));
        Path cache = Files.createDirectories(Path.of(env("CACHE_DIR", ".local/blob-cache")));

        AtomicReference<Client> clientRef = new AtomicReference<>();
        GradingFlow gradingFlow = new GradingFlow(scoring);
        SessionFlow sessionFlow = new SessionFlow(clientRef, gradingFlow);
        Registry registry = new Registry(List.<Flow<?>>of(sessionFlow, gradingFlow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache.toString(), 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder()
                        .maxConcurrentTasks(64).reservedRpcTasks(16)
                        .appWorkerID("marking-" + UUID.randomUUID()).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(server));
        clientRef.set(client);

        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); } catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        SessionController controller = new SessionController(client, sessionFlow, gradingFlow);
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(Executors.newFixedThreadPool(64));
        http.createContext("/", ex -> {
            try { route(controller, ex); }
            catch (IllegalArgumentException e) { send(ex, 400, Map.of("error", String.valueOf(e.getMessage()))); }
            catch (Exception e) { send(ex, 503, Map.of("error", e.toString())); }
        });
        http.start();
        System.out.println("READY http://127.0.0.1:" + port);

        CountDownHook.await(() -> {
            http.stop(1);
            try { worker.close(); workerThread.join(); } catch (Exception ignored) { }
            client.close();
            blobCache.close();
        }, workerResult);
    }

    static void route(SessionController c, HttpExchange ex) throws IOException {
        String method = ex.getRequestMethod();
        String[] p = Arrays.stream(ex.getRequestURI().getPath().split("/")).filter(s -> !s.isEmpty())
                .map(s -> java.net.URLDecoder.decode(s, StandardCharsets.UTF_8)).toArray(String[]::new);
        if (p.length == 1 && p[0].equals("sessions") && method.equals("POST")) {
            SessionStart in = JSON.readValue(ex.getRequestBody(), SessionStart.class);
            try {
                String run = c.startSession(in.sessionNumber(), in.sheets());
                send(ex, 201, Map.of("sessionNumber", in.sessionNumber(), "runId", run));
            } catch (FlowAlreadyStartedException e) {
                send(ex, 409, Map.of("error", "session number already used"));
            }
        } else if (p.length == 3 && p[0].equals("sessions") && p[2].equals("sheets") && method.equals("POST")) {
            Map<String, Object> raw = JSON.readValue(ex.getRequestBody(), Map.class);
            if (raw.containsKey("sheets")) {
                List<Sheet> sheets = JSON.convertValue(raw.get("sheets"), JSON.getTypeFactory().constructCollectionType(List.class, Sheet.class));
                send(ex, 200, c.submitSheets(p[1], sheets));
            } else {
                SessionController.SheetResult r = c.submitSheet(p[1], JSON.convertValue(raw, Sheet.class));
                int code = switch (r.outcome()) {
                    case ACCEPTED, ALREADY_ACCEPTED -> 202;
                    case SESSION_FULL, SESSION_BUSY -> 429;      // send it again later
                    case SESSION_ENDED -> 409;                    // session has ended: refused
                    case SESSION_NOT_FOUND -> 404;
                    case INVALID -> 400;
                };
                send(ex, code, r);
            }
        } else if (p.length == 2 && p[0].equals("sessions") && method.equals("GET")) {
            Optional<SessionStatus> s = c.getSession(p[1]);
            if (s.isPresent()) send(ex, 200, s.get()); else send(ex, 404, Map.of("error", "unknown session"));
        } else if (p.length == 2 && p[0].equals("gradings") && method.equals("GET")) {
            Optional<GradingInfo> g = c.getGrading(p[1]);
            if (g.isPresent()) send(ex, 200, g.get()); else send(ex, 404, Map.of("error", "unknown grading"));
        } else {
            send(ex, 404, Map.of("error", "no such route"));
        }
    }

    static void send(HttpExchange ex, int code, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }

    static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isBlank() ? d : v;
    }

    /** Block until the worker dies or the JVM is told to stop, then run cleanup once. */
    static final class CountDownHook {
        static void await(Runnable cleanup, CompletableFuture<Void> workerResult) throws Exception {
            Thread hook = new Thread(cleanup);
            Runtime.getRuntime().addShutdownHook(hook);
            try { workerResult.get(); } finally { /* shutdown hook handles cleanup */ }
        }
    }
}
