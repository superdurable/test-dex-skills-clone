package com.acme.transfer;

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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

/**
 * Minimal controller.
 *   POST /transfers        {"transferId"?, "source","destination","product","quantity","note"?} -> starts a transfer
 *   GET  /transfers/{id}   -> {"transferId","status","stage","detail"}
 * Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (required), PORT (default 8080).
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dexAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));

        TransferFlow flow = new TransferFlow(WarehouseClient.fromEnv());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(Files.createTempDirectory("transfer-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(dexAddress));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); } catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.createContext("/transfers", ex -> handle(ex, flow, client));
        http.start();
        System.out.println("transfer controller listening on " + http.getAddress());

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                http.stop(1);
                worker.close();
                workerThread.join();
                client.close();
                cache.close();
            } catch (Exception ignored) { }
        }));
        workerResult.join();
    }

    static void handle(HttpExchange ex, TransferFlow flow, Client client) throws IOException {
        try {
            String path = ex.getRequestURI().getPath();
            String method = ex.getRequestMethod();
            if (method.equals("POST") && path.equals("/transfers")) {
                start(ex, flow, client);
            } else if (method.equals("GET") && path.startsWith("/transfers/") && path.length() > 11) {
                read(ex, flow, client, path.substring(11));
            } else {
                reply(ex, 404, Map.of("error", "not found"));
            }
        } catch (Exception e) {
            reply(ex, 500, Map.of("error", String.valueOf(e)));
        }
    }

    static void start(HttpExchange ex, TransferFlow flow, Client client) throws IOException {
        TransferRequest t;
        try {
            t = JSON.readValue(ex.getRequestBody(), TransferRequest.class);
        } catch (Exception e) {
            reply(ex, 400, Map.of("error", "invalid JSON"));
            return;
        }
        if (blank(t.source) || blank(t.destination) || blank(t.product) || t.quantity == null || t.quantity <= 0
                || t.source.equals(t.destination)) {
            reply(ex, 400, Map.of("error", "source, destination (different), product and positive quantity are required"));
            return;
        }
        if (blank(t.transferId)) t.transferId = "transfer-" + UUID.randomUUID();
        try {
            // Request ID = transfer ID: a repeated submit of the same transfer starts nothing new.
            client.startFlow(flow, t.transferId, t, StartFlowOptions.newBuilder()
                    .requestId(t.transferId)
                    .ignoreAlreadyStarted(true)
                    .addAttribute(flow.status, TransferFlow.IN_PROGRESS)
                    .addAttribute(flow.stage, "check-stock")
                    .build());
        } catch (FlowAlreadyStartedException e) {
            reply(ex, 409, Map.of("error", "transfer id already used", "transferId", t.transferId));
            return;
        }
        reply(ex, 202, Map.of("transferId", t.transferId, "status", TransferFlow.IN_PROGRESS));
    }

    static void read(HttpExchange ex, TransferFlow flow, Client client, String id) throws IOException {
        try {
            AttributeValues v = client.getAttributes(id, flow.status, flow.stage, flow.detail);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("transferId", id);
            out.put("status", v.get(flow.status).orElse(TransferFlow.IN_PROGRESS));
            out.put("stage", v.get(flow.stage).orElse(null));
            out.put("detail", v.get(flow.detail).orElse(null));
            reply(ex, 200, out);
        } catch (FlowNotFoundException e) {
            reply(ex, 404, Map.of("error", "unknown transfer", "transferId", id));
        }
    }

    static boolean blank(String s) { return s == null || s.isBlank(); }

    static void reply(HttpExchange ex, int code, Object body) throws IOException {
        byte[] b = JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }
}
