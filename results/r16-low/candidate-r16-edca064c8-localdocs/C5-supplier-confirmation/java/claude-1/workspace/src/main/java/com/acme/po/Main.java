package com.acme.po;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

/**
 * Worker + minimal HTTP controller.
 *   POST /purchase-orders                       {"purchaseOrderNumber":"PO-1"}
 *   POST /purchase-orders/{n}/confirm|decline|cancel   {"note":"..."}
 *   GET  /purchase-orders/{n}
 */
public class Main {
    static final ObjectMapper M = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dexAddress = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(env("PORT", "8080"));
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        Duration window = Duration.ofSeconds(Long.parseLong(env("PO_ANSWER_WINDOW_SECONDS", "172800")));

        PurchaseOrderFlow flow = new PurchaseOrderFlow(new FulfilmentClient(services), window);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("po-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(dexAddress));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); }
            catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.createContext("/purchase-orders", ex -> {
            try { handle(ex, flow, client); }
            catch (Exception e) { send(ex, 500, Map.of("error", String.valueOf(e.getMessage()))); }
        });
        http.start();
        System.out.println("READY port=" + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(0);
            try { worker.close(); wt.join(); client.close(); cache.close(); } catch (Exception ignored) {}
        }));
        workerResult.get();
    }

    static void handle(HttpExchange ex, PurchaseOrderFlow flow, Client client) throws Exception {
        String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
        String method = ex.getRequestMethod();
        String body = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
        JsonNode json = body.isBlank() ? M.createObjectNode() : M.readTree(body);

        if (p.length == 1 && method.equals("POST")) {
            String number = json.path("purchaseOrderNumber").asText("");
            if (number.isBlank()) { send(ex, 400, Map.of("error", "purchaseOrderNumber required")); return; }
            // Flow ID = PO number; request ID = PO number makes a repeated start idempotent.
            client.startFlow(flow, flowId(number), new PurchaseOrderRequest(number),
                    StartFlowOptions.newBuilder().requestId("start-" + number).ignoreAlreadyStarted(true)
                            .addAttribute(flow.outcome, PurchaseOrderFlow.AWAITING).build());
            send(ex, 202, state(flow, client, number));
        } else if (p.length == 2 && method.equals("GET")) {
            send(ex, 200, state(flow, client, p[1]));
        } else if (p.length == 3 && method.equals("POST")) {
            String number = p[1];
            PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, flowId(number));
            Reply reply = new Reply(json.path("note").asText(""));
            String r;
            switch (p[2]) {
                case "confirm" -> r = client.invokeRPC(stub::confirm, reply);
                case "decline" -> r = client.invokeRPC(stub::decline, reply);
                case "cancel" -> r = client.invokeRPC(stub::cancel, reply);
                default -> { send(ex, 404, Map.of("error", "unknown action")); return; }
            }
            Map<String, Object> out = state(flow, client, number);
            out.put("result", r);
            send(ex, 200, out);
        } else {
            send(ex, 404, Map.of("error", "not found"));
        }
    }

    static String flowId(String number) { return "purchase-order-" + number; }

    static Map<String, Object> state(PurchaseOrderFlow flow, Client client, String number) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("purchaseOrderNumber", number);
        try {
            AttributeValues v = client.getAttributes(flowId(number), flow.outcome, flow.outcomeNote,
                    flow.cancelReason, flow.fulfilmentNumber, flow.fulfilmentStatus);
            m.put("outcome", v.get(flow.outcome).orElse(PurchaseOrderFlow.AWAITING));
            v.get(flow.outcomeNote).ifPresent(x -> m.put("note", x));
            v.get(flow.cancelReason).ifPresent(x -> m.put("cancelReason", x));
            v.get(flow.fulfilmentNumber).ifPresent(x -> m.put("fulfilmentNumber", x));
            v.get(flow.fulfilmentStatus).ifPresent(x -> m.put("fulfilmentStatus", x));
            m.put("final", !PurchaseOrderFlow.AWAITING.equals(m.get("outcome")));
        } catch (FlowNotFoundException e) {
            m.put("outcome", "NOT_FOUND");
        }
        return m;
    }

    static void send(HttpExchange ex, int code, Object body) throws IOException {
        byte[] b = M.writeValueAsBytes(body);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }

    static String env(String k, String d) { String v = System.getenv(k); return v == null ? d : v; }
}
