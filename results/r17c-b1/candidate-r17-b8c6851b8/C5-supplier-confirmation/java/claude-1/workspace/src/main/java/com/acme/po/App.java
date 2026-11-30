package com.acme.po;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;

/**
 * Minimal controller.
 *   POST /purchase-orders                 {"purchaseOrderNumber":"PO-1"}  start
 *   POST /purchase-orders/{po}/confirm    {"note":"..."}                  supplier confirms
 *   POST /purchase-orders/{po}/decline    {"note":"..."}                  supplier declines
 *   POST /purchase-orders/{po}/cancel     {"note":"..."}                  buyer cancels
 *   GET  /purchase-orders/{po}                                            state / outcome
 * Env: DEX_SERVER_ADDRESS (127.0.0.1:8801), DEX_TEST_SERVICES_URL, PORT (8080),
 *      PO_ANSWER_WINDOW_SECONDS (172800 = 48h), BLOB_CACHE_DIR.
 */
public class App {
    private static final ObjectMapper M = new ObjectMapper();
    private final PurchaseOrderFlow flow;
    private final Client client;

    App(PurchaseOrderFlow flow, Client client) { this.flow = flow; this.client = client; }

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL not set");
        long window = Long.parseLong(env("PO_ANSWER_WINDOW_SECONDS", String.valueOf(48L * 3600)));
        int port = Integer.parseInt(env("PORT", "8080"));
        String cacheDir = System.getenv("BLOB_CACHE_DIR");
        if (cacheDir == null) cacheDir = Files.createTempDirectory("po-blob-cache").toString();

        PurchaseOrderFlow flow = new PurchaseOrderFlow(new FulfilmentClient(services), Duration.ofSeconds(window));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir, 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(dex));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); }
            catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        App app = new App(flow, client);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/purchase-orders", app::route);
        server.start();
        System.out.println("listening on " + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try { worker.close(); wt.join(); client.close(); cache.close(); } catch (Exception ignored) { }
        }));
        workerResult.join();
    }

    private static String env(String k, String d) { String v = System.getenv(k); return v == null || v.isBlank() ? d : v; }

    private void route(HttpExchange ex) throws IOException {
        int code = 500; ObjectNode out = M.createObjectNode();
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            code = 404; out.put("error", "not found");
            JsonNode body = M.createObjectNode();
            if (p.length == 1 && method.equals("POST")) {
                body = readBody(ex);
                String po = body.path("purchaseOrderNumber").asText("").trim();
                if (po.isEmpty()) { code = 400; out = err("purchaseOrderNumber required"); }
                else { code = 200; out = start(po); }
            } else if (p.length == 2 && method.equals("GET")) {
                code = 200; out = state(p[1]);
            } else if (p.length == 3 && method.equals("POST")) {
                body = readBody(ex);
                String note = body.path("note").asText("");
                String po = p[1];
                PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, po);
                String r;
                switch (p[2]) {
                    case "confirm" -> r = client.invokeRPC(stub::confirm, note);
                    case "decline" -> r = client.invokeRPC(stub::decline, note);
                    case "cancel" -> r = client.invokeRPC(stub::cancel, note);
                    default -> r = null;
                }
                if (r != null) {
                    code = 200; out = state(po);
                    out.put("result", r);
                }
            }
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            // closed run: answers are too late; reads of attributes still work
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            try {
                code = 200; out = state(p[1]); out.put("result", "IGNORED_FINAL_" + out.path("status").asText());
            } catch (FlowNotFoundException nf) { code = 404; out = err("purchase order not found"); }
        } catch (FlowClosingException e) {
            code = 409; out = err("purchase order is closing; read its state again");
        } catch (Exception e) {
            code = 500; out = err(e.toString());
        }
        byte[] bytes = M.writeValueAsBytes(out);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }

    private static JsonNode readBody(HttpExchange ex) throws IOException {
        byte[] b = ex.getRequestBody().readAllBytes();
        return b.length == 0 ? M.createObjectNode() : M.readTree(new String(b, StandardCharsets.UTF_8));
    }

    private static ObjectNode err(String m) { ObjectNode n = M.createObjectNode(); n.put("error", m); return n; }

    private ObjectNode start(String po) {
        try {
            client.startFlow(flow, po, new PurchaseOrderRequest(po), StartFlowOptions.newBuilder()
                    .requestId("start-" + po)
                    .ignoreAlreadyStarted(true)
                    .addAttribute(flow.status, PurchaseOrderFlow.AWAITING)
                    .build());
        } catch (FlowAlreadyStartedException e) {
            return err("purchase order number already used");
        }
        return state(po);
    }

    private ObjectNode state(String po) {
        AttributeValues v = client.getAttributes(po, flow.status, flow.reason, flow.note,
                flow.fulfilmentNumber, flow.fulfilmentState);
        ObjectNode n = M.createObjectNode();
        n.put("purchaseOrderNumber", po);
        String st = v.get(flow.status).orElse(PurchaseOrderFlow.AWAITING);
        n.put("status", st);
        n.put("final", !PurchaseOrderFlow.AWAITING.equals(st));
        opt(n, "reason", v.get(flow.reason));
        opt(n, "note", v.get(flow.note));
        opt(n, "fulfilmentNumber", v.get(flow.fulfilmentNumber));
        opt(n, "fulfilmentState", v.get(flow.fulfilmentState));
        return n;
    }

    private static void opt(ObjectNode n, String k, Optional<String> v) { v.ifPresent(x -> n.put(k, x)); }
}
