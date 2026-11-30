package shelter;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Worker + minimal HTTP controller.
 *
 *   POST /applications                     {applicationNumber, applicant, animal}   start
 *   GET  /applications/{n}                                                          state
 *   POST /applications/{n}/decision        {decision: "approve"|"decline"}          counselor
 *   POST /applications/{n}/withdrawal                                               applicant
 *   POST /visits                           {visitNumber, applicationNumber?, applicant?, animal?, requestId?}  direct visit start
 *   GET  /visits/{n}                                                                visit state
 *   POST /visits/{n}/stop                                                           stop a visit
 *
 * Environment: DEX_SERVER_ADDRESS (127.0.0.1:8801), DEX_TEST_SERVICES_URL (required), HTTP_PORT (8080),
 * VISIT_LIMIT_SECONDS (21 days), RECONCILE_SECONDS (900).
 */
public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final Client client;
    private final HomeVisitFlow visitFlow;
    private final AdoptionApplicationFlow appFlow;
    private final Duration visitLimit;

    private Main(Client client, HomeVisitFlow visitFlow, AdoptionApplicationFlow appFlow, Duration visitLimit) {
        this.client = client;
        this.visitFlow = visitFlow;
        this.appFlow = appFlow;
        this.visitLimit = visitLimit;
    }

    public static void main(String[] args) throws Exception {
        String server = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(env("HTTP_PORT", "8080"));
        Duration visitLimit = Duration.ofSeconds(Long.parseLong(env("VISIT_LIMIT_SECONDS", String.valueOf(HomeVisitFlow.VISIT_LIMIT.toSeconds()))));
        Duration reconcile = Duration.ofSeconds(Long.parseLong(env("RECONCILE_SECONDS", "900")));

        VisitService visits = VisitService.fromEnvironment();
        ClientRef clientRef = new ClientRef();
        HomeVisitFlow visitFlow = new HomeVisitFlow(visits, clientRef);
        AdoptionApplicationFlow appFlow = new AdoptionApplicationFlow(visits, clientRef, visitFlow, visitLimit, reconcile);
        Registry registry = new Registry(List.<Flow<?>>of(appFlow, visitFlow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("adoption-cache").toString(), 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(server));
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

        Main app = new Main(client, visitFlow, appFlow, visitLimit);
        HttpServer http = HttpServer.create(new InetSocketAddress(port), 0);
        http.createContext("/", app::route);
        http.start();
        System.out.println("adoption controller listening on :" + port);

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try {
                worker.close();
                workerThread.join();
                client.close();
                cache.close();
            } catch (Exception ignored) {
            }
        }));
        try {
            workerResult.get(); // blocks until the Worker stops; a failure ends the process
        } catch (Exception e) {
            System.err.println("worker stopped: " + e);
            System.exit(1);
        }
    }

    // ---- routing ----------------------------------------------------------------------------------------

    private void route(HttpExchange ex) throws IOException {
        try {
            String[] p = Arrays.stream(ex.getRequestURI().getPath().split("/")).filter(s -> !s.isEmpty()).toArray(String[]::new);
            String m = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("applications") && m.equals("POST")) {
                reply(ex, startApplication(body(ex)));
            } else if (p.length == 2 && p[0].equals("applications") && m.equals("GET")) {
                reply(ex, applicationState(p[1]));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("decision") && m.equals("POST")) {
                reply(ex, decide(p[1], body(ex)));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("withdrawal") && m.equals("POST")) {
                reply(ex, withdraw(p[1]));
            } else if (p.length == 1 && p[0].equals("visits") && m.equals("POST")) {
                reply(ex, startVisit(body(ex)));
            } else if (p.length == 2 && p[0].equals("visits") && m.equals("GET")) {
                reply(ex, visitState(p[1]));
            } else if (p.length == 3 && p[0].equals("visits") && p[2].equals("stop") && m.equals("POST")) {
                reply(ex, stopVisit(p[1]));
            } else {
                reply(ex, new Out(404, Map.of("error", "not found")));
            }
        } catch (BadRequest e) {
            reply(ex, new Out(400, Map.of("error", e.getMessage())));
        } catch (FlowNotFoundException e) {
            reply(ex, new Out(404, Map.of("error", "unknown number")));
        } catch (DexServiceException e) {
            reply(ex, new Out(503, Map.of("error", "dex unavailable: " + e.getMessage())));
        } catch (RuntimeException e) {
            reply(ex, new Out(500, Map.of("error", String.valueOf(e.getMessage()))));
        }
    }

    // ---- applications -----------------------------------------------------------------------------------

    private Out startApplication(JsonNode in) {
        String number = required(in, "applicationNumber");
        var request = new AdoptionApplicationFlow.ApplicationRequest(number, required(in, "applicant"), required(in, "animal"));
        // One logical start per application number: a repeated request returns the same run.
        client.startFlow(appFlow, AdoptionApplicationFlow.flowId(number), request,
                appFlow.startOptions(request, "application-start:" + number));
        return new Out(201, applicationState(number).body);
    }

    private Out applicationState(String number) {
        String id = AdoptionApplicationFlow.flowId(number);
        var v = client.getAttributes(id, appFlow.status, appFlow.applicationNumber, appFlow.applicant, appFlow.animal,
                appFlow.visitNumber, appFlow.visitOutcome, appFlow.reason, appFlow.stoppedVisitNumber,
                appFlow.visitStopConfirmed);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("applicationNumber", v.get(appFlow.applicationNumber).orElse(number));
        out.put("applicant", v.get(appFlow.applicant).orElse(null));
        out.put("animal", v.get(appFlow.animal).orElse(null));
        out.put("status", v.get(appFlow.status).orElse(null));
        out.put("visitNumber", v.get(appFlow.visitNumber).orElse(null));
        out.put("visitResult", v.get(appFlow.visitOutcome).orElse(null));
        out.put("reason", v.get(appFlow.reason).orElse(null));
        out.put("stoppedVisitNumber", v.get(appFlow.stoppedVisitNumber).orElse(null));
        out.put("visitStopConfirmed", v.get(appFlow.visitStopConfirmed).orElse(false));
        return new Out(200, out);
    }

    private Out decide(String number, JsonNode in) {
        String id = AdoptionApplicationFlow.flowId(number);
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, id);
        AdoptionApplicationFlow.DecisionResult result;
        try {
            result = retryOnLock(() -> client.invokeRPC(stub::decide,
                    new AdoptionApplicationFlow.DecisionInput(required(in, "decision"))));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return new Out(409, Map.of("accepted", false, "error", "application is closed",
                    "application", applicationState(number).body));
        }
        if (result == null) return new Out(503, Map.of("error", "application busy, retry"));
        if (result.accepted()) { // let the Flow apply the decision so the answer shows the new state
            try { client.waitForFlow(id, Duration.ofSeconds(5)); } catch (LongPollTimeoutException | RequestTimeoutException ignored) { }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("accepted", result.accepted());
        out.put("reason", result.reason());
        out.put("application", applicationState(number).body);
        return new Out(result.accepted() ? 200 : 409, out);
    }

    private Out withdraw(String number) {
        String id = AdoptionApplicationFlow.flowId(number);
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, id);
        AdoptionApplicationFlow.WithdrawResult result;
        try {
            result = retryOnLock(() -> client.invokeRPC(stub::withdraw));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // The application already ended (decided): a withdrawal changes nothing.
            return new Out(200, Map.of("applied", false, "application", applicationState(number).body));
        }
        if (result == null) return new Out(503, Map.of("error", "application busy, retry"));
        if (result.applied()) {
            try { client.waitForFlow(id, Duration.ofSeconds(10)); } catch (LongPollTimeoutException | RequestTimeoutException ignored) { }
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("applied", result.applied());
        out.put("application", applicationState(number).body);
        return new Out(200, out);
    }

    // ---- visits (the home visit job, by visit number) --------------------------------------------------

    private Out startVisit(JsonNode in) {
        String visitNumber = required(in, "visitNumber");
        var request = new HomeVisitFlow.VisitRequest(text(in, "applicationNumber"), text(in, "applicant"), text(in, "animal"), null);
        String requestId = text(in, "requestId") != null ? text(in, "requestId") : HomeVisitFlow.newRequestId();
        visitFlow.start(client, visitNumber, request, requestId, visitLimit);
        return new Out(201, visitState(visitNumber).body);
    }

    private Out visitState(String visitNumber) {
        var v = client.getAttributes(visitNumber, visitFlow.visitStatus, visitFlow.applicationNumber);
        FlowInfo info = client.describeFlow(visitNumber);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("visitNumber", visitNumber);
        out.put("status", v.get(visitFlow.visitStatus).orElse(null));
        out.put("applicationNumber", v.get(visitFlow.applicationNumber).orElse(null));
        out.put("jobStatus", info.getStatus().name());
        return new Out(200, out);
    }

    private Out stopVisit(String visitNumber) {
        HomeVisitFlow stub = client.newRpcStub(HomeVisitFlow.class, visitNumber);
        String answer;
        try {
            answer = client.invokeRPC(stub::stopVisit);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            answer = "already closed";
        }
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("result", answer);
        out.put("visit", visitState(visitNumber).body);
        return new Out(200, out);
    }

    // ---- helpers ----------------------------------------------------------------------------------------

    /** An RPC that needs a held lock fails at once; retry briefly with backoff. Null when still busy. */
    private static <T> T retryOnLock(java.util.function.Supplier<T> call) {
        long delay = 50;
        for (int i = 0; i < 12; i++) {
            try {
                return call.get();
            } catch (RpcLockConflictException busy) {
                try { Thread.sleep(delay); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return null; }
                delay = Math.min(delay * 2, 1000);
            }
        }
        return null;
    }

    private record Out(int status, Object body) {}

    private static final class BadRequest extends RuntimeException {
        BadRequest(String m) { super(m); }
    }

    private static JsonNode body(HttpExchange ex) throws IOException {
        byte[] bytes = ex.getRequestBody().readAllBytes();
        if (bytes.length == 0) return JSON.createObjectNode();
        try { return JSON.readTree(bytes); } catch (IOException e) { throw new BadRequest("invalid JSON"); }
    }

    private static String text(JsonNode n, String f) {
        JsonNode v = n.get(f);
        return v == null || v.isNull() || v.asText().isBlank() ? null : v.asText();
    }

    private static String required(JsonNode n, String f) {
        String v = text(n, f);
        if (v == null) throw new BadRequest(f + " is required");
        return v;
    }

    private static void reply(HttpExchange ex, Out out) throws IOException {
        byte[] bytes = JSON.writeValueAsString(out.body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(out.status, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }

    private static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isBlank() ? d : v;
    }
}
