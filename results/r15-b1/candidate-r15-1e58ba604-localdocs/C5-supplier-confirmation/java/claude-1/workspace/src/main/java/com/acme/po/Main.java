package com.acme.po;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;

/**
 * Minimal controller (no UI).
 *   POST /purchase-orders                      {"purchaseOrderNumber":"PO-1"}   start
 *   POST /purchase-orders/{n}/confirm          {"note":"..."}                    supplier
 *   POST /purchase-orders/{n}/decline          {"note":"..."}                    supplier
 *   POST /purchase-orders/{n}/cancel           {"note":"..."}                    buyer
 *   POST /purchase-orders/{n}/expire-deadline  (skips the 48h Timer; test/operator)
 *   GET  /purchase-orders/{n}                  state and final outcome
 */
public class Main {
    static final ObjectMapper M = new ObjectMapper();
    static PurchaseOrderFlow flow;
    static Client client;

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        int port = Integer.parseInt(env("PORT", "8080"));
        String windowSecs = System.getenv("PO_SUPPLIER_WINDOW_SECONDS");
        flow = windowSecs == null
                ? new PurchaseOrderFlow(services)
                : new PurchaseOrderFlow(services, Duration.ofSeconds(Long.parseLong(windowSecs)));

        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("po-blob-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        client = new Client(registry, cache, new ClientOptions(dex));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); }
            catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.setExecutor(Executors.newFixedThreadPool(8));
        server.createContext("/purchase-orders", Main::handle);
        server.start();
        System.out.println("purchase-order controller on http://127.0.0.1:" + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try { worker.close(); wt.join(); client.close(); cache.close(); } catch (Exception ignored) { }
        }));
        workerResult.join();
    }

    static String env(String k, String d) { String v = System.getenv(k); return v == null || v.isBlank() ? d : v; }

    static void handle(HttpExchange ex) throws IOException {
        int status; Object body;
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            JsonNode in = readBody(ex);
            if (p.length == 1 && method.equals("POST")) {
                String n = text(in, "purchaseOrderNumber");
                if (n == null || n.isBlank()) { status = 400; body = Map.of("error", "purchaseOrderNumber required"); }
                else { start(n); status = 201; body = state(n); }
            } else if (p.length == 2 && method.equals("GET")) {
                Map<String, Object> s = state(p[1]);
                status = s == null ? 404 : 200; body = s == null ? Map.of("error", "unknown purchase order") : s;
            } else if (p.length == 3 && method.equals("POST")) {
                String n = p[1];
                switch (p[2]) {
                    case "confirm", "decline", "cancel" -> {
                        Answer a = answer(n, p[2], text(in, "note"));
                        if (a == null) { status = 404; body = Map.of("error", "unknown purchase order"); }
                        else {
                            status = a.received ? 202 : 409;
                            Map<String, Object> m = new LinkedHashMap<>();
                            m.put("received", a.received);
                            m.put("finalOutcome", a.received ? null : a.outcome);
                            m.put("state", state(n));
                            body = m;
                        }
                    }
                    case "expire-deadline" -> {
                        // The Timer exists once the first WaitFor has committed; retry briefly after a fresh start.
                        for (int i = 0; ; i++) {
                            try {
                                client.skipTimer(n, StepExecutionId.of("AwaitAnswer", 1), TimerId.byConditionId(PurchaseOrderFlow.DEADLINE_TIMER));
                                break;
                            } catch (RuntimeException e) {
                                if (i >= 10) throw e;
                                Thread.sleep(300);
                            }
                        }
                        status = 202; body = Map.of("skipped", true);
                    }
                    default -> { status = 404; body = Map.of("error", "not found"); }
                }
            } else { status = 404; body = Map.of("error", "not found"); }
        } catch (Exception e) {
            status = 500; body = Map.of("error", String.valueOf(e));
        }
        byte[] out = M.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }

    static JsonNode readBody(HttpExchange ex) throws IOException {
        byte[] b = ex.getRequestBody().readAllBytes();
        return b.length == 0 ? M.createObjectNode() : M.readTree(new String(b, StandardCharsets.UTF_8));
    }

    static String text(JsonNode n, String f) { return n.hasNonNull(f) ? n.get(f).asText() : null; }

    static void start(String n) {
        // Same request ID: a repeated start returns the existing run instead of failing.
        client.startFlow(flow, n, new PoRequest(n), StartFlowOptions.newBuilder()
                .requestId("start-" + n).ignoreAlreadyStarted(true).build());
    }

    /** Sends the answer; returns the RPC reply, or the final outcome when the Flow is already closed. */
    static Answer answer(String n, String kind, String note) throws InterruptedException {
        if (state(n) == null) return null;
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, n);
        String requestId = null;
        for (int attempt = 0; attempt < 8; attempt++) {
            try {
                RPCInvokeOptions opts = RPCInvokeOptions.newBuilder().build();
                return switch (kind) {
                    case "confirm" -> client.invokeRPC(stub::confirmPurchaseOrder, note == null ? "" : note);
                    case "decline" -> client.invokeRPC(stub::declinePurchaseOrder, note == null ? "" : note);
                    default -> client.invokeRPC(stub::cancelPurchaseOrder, note == null ? "" : note);
                };
            } catch (RpcLockConflictException busy) {
                Thread.sleep(50L << Math.min(attempt, 5));
            } catch (RuntimeException e) {
                // Closed run: the RPC cannot run any more, the stored outcome is final.
                Map<String, Object> s = state(n);
                if (s != null && !PurchaseOrderFlow.PENDING.equals(s.get("outcome"))) {
                    return new Answer(false, (String) s.get("outcome"));
                }
                throw e;
            }
        }
        throw new IllegalStateException("purchase order busy, retry");
    }

    static Map<String, Object> state(String n) {
        AttributeValues v;
        try {
            v = client.getAttributes(n, flow.outcome, flow.outcomeReason, flow.outcomeNote, flow.fulfilmentNumber);
        } catch (RuntimeException e) {
            return null; // no such run
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("purchaseOrderNumber", n);
        m.put("outcome", v.get(flow.outcome).orElse(PurchaseOrderFlow.PENDING));
        m.put("final", v.get(flow.outcome).isPresent());
        v.get(flow.outcomeReason).ifPresent(x -> m.put("reason", x));
        v.get(flow.outcomeNote).ifPresent(x -> m.put("note", x));
        v.get(flow.fulfilmentNumber).ifPresent(x -> m.put("fulfilmentNumber", x));
        return m;
    }
}
