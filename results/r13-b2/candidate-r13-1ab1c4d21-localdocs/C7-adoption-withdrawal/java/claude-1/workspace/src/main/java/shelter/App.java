package shelter;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import shelter.Dtos.*;

/**
 * Worker plus minimal controller.
 *
 * Environment: DEX_ADDRESS (Dex server host:port, default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (visit service),
 * PORT (controller port, default 8080), DEX_CACHE_DIR (blob cache directory).
 *
 * Application:  POST /applications                  {applicationNumber?, applicant, animal}
 *               GET  /applications/{no}             state
 *               POST /applications/{no}/decision    {approve, counselor, note}
 *               POST /applications/{no}/withdrawal  {reason}
 * Home visits:  POST /visits                        {visitNumber, applicationNumber?, applicant?, animal?}
 *               GET  /visits/{no}                   state
 *               POST /visits/{no}/stop              {reason?}
 */
public final class App {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final Client client;
    private final AdoptionApplicationFlow applicationFlow;
    private final HomeVisitFlow visitFlow;

    private App(Client client, AdoptionApplicationFlow a, HomeVisitFlow v) {
        this.client = client;
        this.applicationFlow = a;
        this.visitFlow = v;
    }

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        int port = Integer.parseInt(env("PORT", "8080"));
        String cacheDir = env("DEX_CACHE_DIR", Files.createTempDirectory("shelter-cache").toString());
        Files.createDirectories(Path.of(cacheDir));

        VisitServiceClient service = new VisitServiceClient(services);
        AtomicReference<Client> clientRef = new AtomicReference<>();
        AdoptionApplicationFlow applicationFlow = new AdoptionApplicationFlow(service, clientRef);
        HomeVisitFlow visitFlow = new HomeVisitFlow(service, clientRef);
        applicationFlow.setVisitFlow(visitFlow);

        Registry registry = new Registry(List.<Flow<?>>of(applicationFlow, visitFlow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDir, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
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
        try {
            worker.waitPullRegistered(java.time.Duration.ofSeconds(30));
        } catch (Exception e) {
            worker.close();
            throw e;
        }

        App app = new App(client, applicationFlow, visitFlow);
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(Executors.newFixedThreadPool(16));
        http.createContext("/", app::handle);
        http.start();
        System.out.println("controller listening on " + http.getAddress());

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try {
                worker.close();
                workerThread.join();
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            client.close();
            blobCache.close();
        }));
        workerResult.get(); // a Worker failure fails the process
    }

    private static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isBlank() ? d : v;
    }

    // ---- routing

    private void handle(HttpExchange ex) throws IOException {
        int code;
        Object body;
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("applications") && method.equals("POST")) {
                Object[] r = submit(read(ex, ApplicationRequest.class));
                code = (int) r[0]; body = r[1];
            } else if (p.length == 2 && p[0].equals("applications") && method.equals("GET")) {
                body = applicationState(p[1]); code = 200;
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("decision") && method.equals("POST")) {
                Decision d = read(ex, Decision.class);
                body = writeRpc(p[1], () -> client.invokeRPC(stub(p[1])::decide, d)); code = 200;
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("withdrawal") && method.equals("POST")) {
                Withdrawal w = readOrNull(ex, Withdrawal.class);
                body = writeRpc(p[1], () -> client.invokeRPC(stub(p[1])::withdraw, w)); code = 200;
            } else if (p.length == 1 && p[0].equals("visits") && method.equals("POST")) {
                Object[] r = startVisit(read(ex, VisitRequest.class));
                code = (int) r[0]; body = r[1];
            } else if (p.length == 2 && p[0].equals("visits") && method.equals("GET")) {
                body = visitState(p[1]); code = 200;
            } else if (p.length == 3 && p[0].equals("visits") && p[2].equals("stop") && method.equals("POST")) {
                body = stopVisit(p[1], readOrNull(ex, Map.class)); code = 200;
            } else {
                code = 404; body = Map.of("error", "no such route");
            }
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            code = 404; body = Map.of("error", "not found or already closed");
        } catch (FlowClosingException e) {
            code = 409; body = Map.of("error", "closing");
        } catch (RpcLockConflictException e) {
            code = 503; body = Map.of("error", "busy, retry");
        } catch (IllegalArgumentException e) {
            code = 400; body = Map.of("error", String.valueOf(e.getMessage()));
        } catch (Exception e) {
            code = 500; body = Map.of("error", String.valueOf(e));
        }
        byte[] out = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }

    private static <T> T read(HttpExchange ex, Class<T> type) throws IOException {
        T v = readOrNull(ex, type);
        if (v == null) throw new IllegalArgumentException("request body required");
        return v;
    }

    private static <T> T readOrNull(HttpExchange ex, Class<T> type) throws IOException {
        byte[] b = ex.getRequestBody().readAllBytes();
        if (b.length == 0) return null;
        try {
            return JSON.readValue(new String(b, StandardCharsets.UTF_8), type);
        } catch (IOException e) {
            throw new IllegalArgumentException("invalid JSON: " + e.getMessage());
        }
    }

    private AdoptionApplicationFlow stub(String applicationNumber) {
        return client.newRpcStub(AdoptionApplicationFlow.class, applicationNumber);
    }

    /** An RPC fails at once when a Step holds the status lock; the Step holds it only briefly, so retry a few times. */
    private static <T> T withRetry(Supplier<T> call) throws InterruptedException {
        for (int i = 0; ; i++) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                if (i >= 8) throw busy;
                Thread.sleep(50L * (i + 1));
            }
        }
    }

    /** A write to a closed application changes nothing: answer with its final status instead of an error. */
    private RpcOutcome writeRpc(String no, Supplier<RpcOutcome> call) throws InterruptedException {
        try {
            return withRetry(call);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            ApplicationState s = applicationState(no); // FlowNotFoundException when it never existed
            return new RpcOutcome(false, s.status(), "application is already closed: " + s.status());
        }
    }

    // ---- applications

    private Object[] submit(ApplicationRequest in) {
        if (in.applicant() == null || in.applicant().isBlank() || in.animal() == null || in.animal().isBlank()) {
            throw new IllegalArgumentException("applicant and animal are required");
        }
        String no = in.applicationNumber() == null || in.applicationNumber().isBlank()
                ? "APP-" + UUID.randomUUID().toString().substring(0, 8).toUpperCase() : in.applicationNumber();
        ApplicationRequest req = new ApplicationRequest(no, in.applicant(), in.animal());
        try {
            // Request ID derived from the application number: a repeated submission of it is the same start.
            client.startFlow(applicationFlow, no, req,
                    AdoptionApplicationFlow.startOptions(req, "submit-" + no, applicationFlow));
        } catch (FlowAlreadyStartedException e) {
            return new Object[] {409, Map.of("error", "application number already used", "applicationNumber", no)};
        }
        return new Object[] {201, Map.of("applicationNumber", no, "status", AdoptionApplicationFlow.HOME_VISIT,
                "visitNumber", AdoptionApplicationFlow.defaultVisitNumber(no))};
    }

    private ApplicationState applicationState(String no) {
        AdoptionApplicationFlow f = applicationFlow;
        AttributeValues v = client.getAttributes(no, f.status, f.applicationNumber, f.applicant, f.animal,
                f.visitNumber, f.visitResult, f.stoppedVisitNumber, f.decisionBy, f.decisionNote, f.reason);
        FlowInfo info = client.describeFlow(no);
        return new ApplicationState(no, v.get(f.applicant).orElse(null), v.get(f.animal).orElse(null),
                v.get(f.status).orElse(null), v.get(f.visitNumber).orElse(null), v.get(f.visitResult).orElse(null),
                v.get(f.stoppedVisitNumber).orElse(null), v.get(f.decisionBy).orElse(null),
                v.get(f.decisionNote).orElse(null), v.get(f.reason).orElse(null), info.getStatus().name());
    }

    // ---- home visits

    private Object[] startVisit(VisitRequest in) {
        if (in.visitNumber() == null || in.visitNumber().isBlank()) throw new IllegalArgumentException("visitNumber is required");
        VisitRequest req = new VisitRequest(in.visitNumber(), in.applicationNumber(), in.applicant(), in.animal(), null);
        try {
            // A visit that is still running is left alone (ignoreAlreadyStarted covers an identical retry only).
            client.startFlow(visitFlow, req.visitNumber(), req,
                    HomeVisitFlow.startOptions("visit-" + req.visitNumber() + "-" + UUID.randomUUID()));
        } catch (FlowAlreadyStartedException e) {
            return new Object[] {200, Map.of("visitNumber", req.visitNumber(), "started", false,
                    "message", "visit is already running")};
        }
        return new Object[] {201, Map.of("visitNumber", req.visitNumber(), "started", true)};
    }

    private VisitState visitState(String no) {
        HomeVisitFlow f = visitFlow;
        AttributeValues v = client.getAttributes(no, f.visitStatus, f.visitResult, f.request);
        FlowInfo info = client.describeFlow(no);
        return new VisitState(no, v.get(f.visitStatus).orElse("booking"), v.get(f.visitResult).orElse(null),
                v.get(f.request).map(VisitRequest::applicationNumber).orElse(null), info.getStatus().name());
    }

    private Map<String, Object> stopVisit(String no, Map<?, ?> body) throws InterruptedException {
        Object reason = body == null ? null : body.get("reason");
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("visitNumber", no);
        HomeVisitFlow stub = client.newRpcStub(HomeVisitFlow.class, no);
        try {
            withRetry(() -> client.invokeRPC(stub::stopVisit, reason == null ? "stopped by visit team" : reason.toString()));
            out.put("stopRequested", true);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
            out.put("stopRequested", false);
            out.put("message", "visit is not running");
        }
        return out;
    }
}
