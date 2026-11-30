package com.agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;

/**
 * Minimal HTTP controller:
 *   POST /applications                       {applicationNumber, traveler, documents[]}  start (idempotent)
 *   GET  /applications/{n}                   current state
 *   GET  /applications/{n}/watch?after=R     long poll: returns once revision > R (or after ~25s)
 *   GET  /applications/{n}/events            server-sent events: the state now and on every change
 *   POST /applications/{n}/pickup-slot       {slot}  traveler picks the passport pickup slot
 */
public final class VisaController implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final VisaApplicationFlow flow;
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final HttpServer http;

    public VisaController(String dexAddress, Services services, int port) throws Exception {
        this.flow = new VisaApplicationFlow(services);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        this.blobCache = BlobCache.open(
                new BlobCacheConfig(Files.createTempDirectory("visa-blobs").toString(), 1L << 28));
        this.worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        this.client = new Client(registry, blobCache, new ClientOptions(dexAddress));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        this.workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
            }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));
        if (workerResult.isCompletedExceptionally()) {
            workerResult.join();
        }
        this.http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(Executors.newCachedThreadPool());
        http.createContext("/applications", this::route);
        http.start();
    }

    public int port() {
        return http.getAddress().getPort();
    }

    // ---- operations ----

    ApplicationState start(VisaApplication app) {
        String flowId = VisaApplicationFlow.flowId(app.applicationNumber());
        // The request ID is the application number: a repeated start is the same start.
        client.startFlow(flow, flowId, app,
                flow.startOptions(app).requestId(flowId).ignoreAlreadyStarted(true).build());
        return state(app.applicationNumber());
    }

    ApplicationState state(String applicationNumber) {
        String flowId = VisaApplicationFlow.flowId(applicationNumber);
        AttributeValues v = client.getAttributes(flowId, flow.traveler, flow.stage, flow.checkStatus,
                flow.caseNumber, flow.pickupSlot, flow.statusRevision);
        FlowInfo info = client.describeFlow(flowId);
        return new ApplicationState(applicationNumber, v.get(flow.traveler).orElse(null),
                v.get(flow.stage).orElse(null), v.get(flow.checkStatus).orElse(null),
                v.get(flow.caseNumber).orElse(null), v.get(flow.pickupSlot).orElse(null),
                v.get(flow.statusRevision).orElse(0L), String.valueOf(info.getStatus()));
    }

    /** Returns as soon as the revision is above {@code after}, or the current state after the wait. */
    ApplicationState watch(String applicationNumber, long after, Duration maxWait) {
        ApplicationState current = state(applicationNumber);
        if (current.revision() > after || !"RUNNING".equals(current.flowStatus())) {
            return current;
        }
        try {
            client.waitForAttributeMatch(VisaApplicationFlow.flowId(applicationNumber), flow.statusRevision,
                    AttributeMatch.greaterThan(after),
                    WaitForAttributeOptions.newBuilder().requestTimeout(maxWait).build());
        } catch (RequestTimeoutException | FlowNotActiveOrNotFoundException | FlowClosingException e) {
            // Nothing new within the wait, or the application just ended: report what is current.
        }
        return state(applicationNumber);
    }

    String choosePickupSlot(String applicationNumber, String slot) {
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class,
                VisaApplicationFlow.flowId(applicationNumber));
        return client.invokeRPC(stub::choosePickupSlot, slot);
    }

    // ---- HTTP ----

    private void route(HttpExchange ex) throws IOException {
        try {
            String[] parts = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            Map<String, String> query = query(ex.getRequestURI().getRawQuery());
            if (parts.length == 1 && method.equals("POST")) {
                VisaApplication app = JSON.readValue(ex.getRequestBody(), VisaApplication.class);
                if (app.applicationNumber() == null || app.applicationNumber().isBlank()
                        || app.traveler() == null || app.traveler().isBlank()) {
                    send(ex, 400, Map.of("error", "applicationNumber and traveler are required"));
                    return;
                }
                send(ex, 202, start(app));
            } else if (parts.length == 2 && method.equals("GET")) {
                send(ex, 200, state(parts[1]));
            } else if (parts.length == 3 && parts[2].equals("watch") && method.equals("GET")) {
                long after = Long.parseLong(query.getOrDefault("after", "0"));
                send(ex, 200, watch(parts[1], after, Duration.ofSeconds(25)));
            } else if (parts.length == 3 && parts[2].equals("events") && method.equals("GET")) {
                events(ex, parts[1]);
            } else if (parts.length == 3 && parts[2].equals("pickup-slot") && method.equals("POST")) {
                Map<?, ?> body = JSON.readValue(ex.getRequestBody(), Map.class);
                Object slot = body.get("slot");
                String chosen = choosePickupSlot(parts[1], slot == null ? null : slot.toString());
                send(ex, 200, Map.of("pickupSlot", chosen));
            } else {
                send(ex, 404, Map.of("error", "not found"));
            }
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            send(ex, 404, Map.of("error", "application not found or no longer open"));
        } catch (WorkerInvocationException e) {
            send(ex, 409, Map.of("error", String.valueOf(e.getMessage())));
        } catch (RpcLockConflictException | FlowClosingException e) {
            send(ex, 409, Map.of("error", "busy or closing, try again"));
        } catch (NumberFormatException | com.fasterxml.jackson.core.JsonProcessingException e) {
            send(ex, 400, Map.of("error", "bad request"));
        } catch (RuntimeException e) {
            send(ex, 500, Map.of("error", String.valueOf(e.getMessage())));
        }
    }

    private void events(HttpExchange ex, String applicationNumber) throws IOException {
        ex.getResponseHeaders().add("Content-Type", "text/event-stream");
        ex.getResponseHeaders().add("Cache-Control", "no-cache");
        ex.sendResponseHeaders(200, 0);
        OutputStream out = ex.getResponseBody();
        long seen = -1;
        try {
            while (true) {
                ApplicationState s = watch(applicationNumber, seen, Duration.ofSeconds(15));
                if (s.revision() != seen) {
                    seen = s.revision();
                    out.write(("data: " + JSON.writeValueAsString(s) + "\n\n").getBytes(StandardCharsets.UTF_8));
                } else {
                    out.write(": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                }
                out.flush();
                if (!"RUNNING".equals(s.flowStatus())) {
                    break;
                }
            }
        } catch (IOException clientGone) {
            // viewer closed the screen
        } finally {
            ex.close();
        }
    }

    private static Map<String, String> query(String raw) {
        Map<String, String> m = new HashMap<>();
        if (raw != null) {
            for (String kv : raw.split("&")) {
                String[] p = kv.split("=", 2);
                m.put(URLDecoder.decode(p[0], StandardCharsets.UTF_8),
                        p.length > 1 ? URLDecoder.decode(p[1], StandardCharsets.UTF_8) : "");
            }
        }
        return m;
    }

    private static void send(HttpExchange ex, int status, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }

    @Override
    public void close() throws InterruptedException {
        http.stop(0);
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }

    public static void main(String[] args) throws Exception {
        String dex = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        VisaController controller = new VisaController(dex, Services.fromEnvironment(), port);
        System.out.println("visa controller listening on " + controller.port() + ", dex " + dex);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                controller.close();
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }));
        Thread.currentThread().join();
    }
}
