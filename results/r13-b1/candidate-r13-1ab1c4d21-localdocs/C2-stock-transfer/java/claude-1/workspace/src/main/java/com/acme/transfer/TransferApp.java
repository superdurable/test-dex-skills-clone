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
import java.util.*;
import java.util.concurrent.CompletableFuture;

/**
 * Minimal controller. POST /transfers starts a transfer; GET /transfers/{id} reads its state.
 * Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL, PORT (default 8080).
 */
public class TransferApp {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String server = Optional.ofNullable(System.getenv("DEX_SERVER_ADDRESS")).orElse("127.0.0.1:8801");
        String services = Objects.requireNonNull(System.getenv("DEX_TEST_SERVICES_URL"), "DEX_TEST_SERVICES_URL");
        int port = Integer.parseInt(Optional.ofNullable(System.getenv("PORT")).orElse("8080"));

        TransferFlow flow = new TransferFlow(new WarehouseClient(services));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(Files.createTempDirectory("transfer-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(server));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); } catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(java.time.Duration.ofSeconds(30));

        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.createContext("/transfers", ex -> {
            try {
                handle(ex, client, flow);
            } catch (Exception e) {
                reply(ex, 500, Map.of("error", String.valueOf(e)));
            }
        });
        http.start();
        System.out.println("transfer controller listening on " + http.getAddress());
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try { worker.close(); wt.join(); client.close(); cache.close(); } catch (Exception ignored) { }
        }));
        workerResult.get(); // fail the process if the worker dies
    }

    @SuppressWarnings("unchecked")
    static void handle(HttpExchange ex, Client client, TransferFlow flow) throws IOException {
        String path = ex.getRequestURI().getPath();
        String method = ex.getRequestMethod();
        if (path.equals("/transfers") && method.equals("POST")) {
            Map<String, Object> b = JSON.readValue(ex.getRequestBody(), Map.class);
            String id = b.get("transferId") instanceof String s && !s.isBlank() ? s : "transfer-" + UUID.randomUUID();
            String source = str(b, "source"), dest = str(b, "destination"), product = str(b, "product");
            Object q = b.get("quantity");
            if (source == null || dest == null || product == null || !(q instanceof Number n) || n.intValue() <= 0
                    || source.equals(dest)) {
                reply(ex, 400, Map.of("error", "need source, destination (different), product, positive integer quantity"));
                return;
            }
            TransferRequest r = new TransferRequest(id, source, dest, product, n.intValue(), str(b, "note"));
            try {
                // Request ID derived from the transfer ID: a repeated submission is the same start.
                client.startFlow(flow, id, new TransferStage(r, 0), StartFlowOptions.newBuilder()
                        .requestId("start-" + id).ignoreAlreadyStarted(true)
                        .addAttribute(flow.status, TransferFlow.IN_PROGRESS).build());
            } catch (FlowAlreadyStartedException dup) {
                reply(ex, 409, Map.of("error", "transfer id already used", "transferId", id));
                return;
            }
            reply(ex, 202, Map.of("transferId", id, "status", TransferFlow.IN_PROGRESS));
        } else if (path.startsWith("/transfers/") && method.equals("GET")) {
            String id = path.substring("/transfers/".length());
            try {
                AttributeValues v = client.getAttributes(id, flow.status, flow.detail, flow.stageAttr);
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("transferId", id);
                out.put("status", v.get(flow.status).orElse(TransferFlow.IN_PROGRESS));
                v.get(flow.detail).ifPresent(d -> out.put("detail", d));
                v.get(flow.stageAttr).ifPresent(s -> out.put("stagesDone", s - 1));
                reply(ex, 200, out);
            } catch (FlowNotFoundException nf) {
                reply(ex, 404, Map.of("error", "unknown transfer"));
            }
        } else {
            reply(ex, 404, Map.of("error", "not found"));
        }
    }

    static String str(Map<String, Object> m, String k) {
        return m.get(k) instanceof String s && !s.isBlank() ? s : null;
    }

    static void reply(HttpExchange ex, int code, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }
}
