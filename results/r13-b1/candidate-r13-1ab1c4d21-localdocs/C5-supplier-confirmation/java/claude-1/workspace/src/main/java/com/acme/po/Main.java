package com.acme.po;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;

/**
 * Minimal controller. Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL,
 * PORT (default 8080), PO_ANSWER_TIMEOUT_SECONDS (default 172800 = 48h).
 *
 * POST /purchase-orders            {"purchaseOrderNumber":"PO-1"}   start
 * POST /purchase-orders/{n}/confirm {"note":"..."}                   supplier confirms
 * POST /purchase-orders/{n}/decline {"note":"..."}                   supplier declines
 * POST /purchase-orders/{n}/cancel  {"note":"..."}                   buyer cancels
 * GET  /purchase-orders/{n}                                          state / final outcome
 */
public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final PurchaseOrderFlow flow;
    private final Client client;

    Main(PurchaseOrderFlow flow, Client client) {
        this.flow = flow;
        this.client = client;
    }

    public static void main(String[] args) throws Exception {
        String server = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        long seconds = Long.parseLong(env("PO_ANSWER_TIMEOUT_SECONDS", "172800"));
        PurchaseOrderFlow flow = new PurchaseOrderFlow(Duration.ofSeconds(seconds), services);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("po-cache").toString(), 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(server));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
                t.printStackTrace();
                System.exit(1);
            }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        int port = Integer.parseInt(env("PORT", "8080"));
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        Main app = new Main(flow, client);
        http.createContext("/purchase-orders", app::handle);
        http.start();
        System.out.println("READY port=" + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                http.stop(1);
                worker.close();
                workerThread.join();
                client.close();
                cache.close();
            } catch (Exception ignored) {
            }
        }));
    }

    private static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isBlank() ? d : v;
    }

    void handle(HttpExchange ex) throws IOException {
        int status;
        Object body;
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            Map<?, ?> in = Map.of();
            byte[] raw = ex.getRequestBody().readAllBytes();
            if (raw.length > 0) {
                in = JSON.readValue(raw, Map.class);
            }
            if (p.length == 1 && method.equals("POST")) {
                Object n = in.get("purchaseOrderNumber");
                if (!(n instanceof String s) || s.isBlank()) {
                    status = 400;
                    body = Map.of("error", "purchaseOrderNumber is required");
                } else {
                    status = 202;
                    body = start(s);
                }
            } else if (p.length == 2 && method.equals("GET")) {
                Map<String, Object> st = state(p[1]);
                status = st == null ? 404 : 200;
                body = st == null ? Map.of("error", "unknown purchase order") : st;
            } else if (p.length == 3 && method.equals("POST")
                    && List.of("confirm", "decline", "cancel").contains(p[2])) {
                Object note = in.get("note");
                Map<String, Object> st = state(p[1]);
                if (st == null) {
                    status = 404;
                    body = Map.of("error", "unknown purchase order");
                } else {
                    Map<String, Object> r = answer(p[1], p[2], note == null ? "" : note.toString());
                    status = Boolean.TRUE.equals(r.get("accepted")) ? 200 : 409;
                    body = r;
                }
            } else {
                status = 404;
                body = Map.of("error", "not found");
            }
        } catch (Exception e) {
            status = 500;
            body = Map.of("error", String.valueOf(e.getMessage()));
        }
        byte[] out = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }

    Map<String, Object> start(String number) {
        // Request ID = PO number: repeating the start is harmless; a PO number is never reused.
        client.startFlow(flow, number, new PurchaseOrderRequest(number),
                StartFlowOptions.newBuilder().requestId(number).ignoreAlreadyStarted(true).build());
        return Map.of("purchaseOrderNumber", number);
    }

    Map<String, Object> answer(String number, String action, String note) throws InterruptedException {
        PurchaseOrderFlow stub = client.newRpcStub(PurchaseOrderFlow.class, number);
        for (int attempt = 0; ; attempt++) {
            try {
                PurchaseOrderFlow.AnswerResult r = switch (action) {
                    case "confirm" -> client.invokeRPC(stub::confirmPurchaseOrder, note);
                    case "decline" -> client.invokeRPC(stub::declinePurchaseOrder, note);
                    default -> client.invokeRPC(stub::cancelPurchaseOrder, note);
                };
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("accepted", r.accepted());
                if (!r.accepted()) {
                    m.put("outcome", r.outcome());
                }
                return m;
            } catch (RpcLockConflictException busy) {
                if (attempt >= 20) {
                    throw busy;
                }
                Thread.sleep(50L * (attempt + 1));
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                // Flow already closed: the outcome is final.
                Map<String, Object> st = state(number);
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("accepted", false);
                m.put("outcome", st == null ? null : st.get("outcome"));
                return m;
            }
        }
    }

    Map<String, Object> state(String number) {
        AttributeValues v;
        try {
            v = client.getAttributes(number, flow.outcome, flow.outcomeNote, flow.cancelReason,
                    flow.fulfilmentNumber, flow.fulfilmentStatus);
        } catch (FlowNotFoundException e) {
            return null;
        }
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("purchaseOrderNumber", number);
        Optional<String> outcome = v.get(flow.outcome);
        m.put("status", outcome.map(o -> o).orElse("AWAITING_SUPPLIER"));
        m.put("outcome", outcome.orElse(null));
        m.put("note", v.get(flow.outcomeNote).orElse(null));
        m.put("cancelReason", v.get(flow.cancelReason).orElse(null));
        m.put("fulfilmentNumber", v.get(flow.fulfilmentNumber).orElse(null));
        m.put("fulfilmentStatus", v.get(flow.fulfilmentStatus).orElse(null));
        return m;
    }
}
