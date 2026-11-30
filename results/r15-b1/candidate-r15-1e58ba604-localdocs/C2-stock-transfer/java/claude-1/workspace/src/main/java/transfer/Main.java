package transfer;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.CompletableFuture;

/**
 * Controller. POST /transfers {transferId?, product, source, destination, quantity, note?}
 * GET /transfers/{id}  -> status. Env: DEX_TEST_SERVICES_URL, DEX_SERVER_ADDRESS (default 127.0.0.1:8801),
 * PORT (default 8080).
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null) throw new IllegalStateException("DEX_TEST_SERVICES_URL not set");
        String server = Optional.ofNullable(System.getenv("DEX_SERVER_ADDRESS")).orElse("127.0.0.1:8801");
        int port = Integer.parseInt(Optional.ofNullable(System.getenv("PORT")).orElse("8080"));

        TransferFlow flow = new TransferFlow(new WarehouseApi(services));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("transfer-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(server));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
                t.printStackTrace();
                System.exit(1);
            }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.createContext("/transfers", ex -> {
            try {
                handle(ex, flow, client);
            } catch (Throwable t) {
                reply(ex, 500, Map.of("error", String.valueOf(t)));
            }
        });
        http.start();
        System.out.println("listening on " + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try {
                http.stop(0);
                worker.close();
                wt.join();
                client.close();
                cache.close();
            } catch (Exception ignored) {
            }
        }));
    }

    @SuppressWarnings("unchecked")
    static void handle(HttpExchange ex, TransferFlow flow, Client client) throws Exception {
        String path = ex.getRequestURI().getPath();
        String[] parts = path.split("/");
        if ("POST".equals(ex.getRequestMethod()) && parts.length == 2) {
            Map<String, Object> in = JSON.readValue(ex.getRequestBody(), Map.class);
            String id = in.get("transferId") instanceof String s && !s.isBlank() ? s : "transfer-" + UUID.randomUUID();
            Object q = in.get("quantity");
            TransferRequest req = new TransferRequest(id, (String) in.get("product"), (String) in.get("source"),
                    (String) in.get("destination"), q instanceof Number n ? n.intValue() : null,
                    (String) in.get("note"));
            // Same transfer ID starts one transfer only; a repeated call returns the same transfer.
            StartFlowOptions opts = StartFlowOptions.newBuilder().requestId("start-" + id)
                    .ignoreAlreadyStarted(true).addAttribute(flow.status, TransferFlow.IN_PROGRESS).build();
            client.startFlow(flow, id, req, opts);
            reply(ex, 202, Map.of("transferId", id));
        } else if ("GET".equals(ex.getRequestMethod()) && parts.length == 3) {
            String id = parts[2];
            try {
                AttributeValues v = client.getAttributes(id, flow.status, flow.stage, flow.detail);
                reply(ex, 200, new TransferView(id, v.get(flow.status).orElse(null),
                        v.get(flow.stage).orElse(null), v.get(flow.detail).orElse(null)));
            } catch (FlowNotFoundException e) {
                reply(ex, 404, Map.of("error", "unknown transfer"));
            }
        } else {
            reply(ex, 404, Map.of("error", "not found"));
        }
    }

    static void reply(HttpExchange ex, int code, Object body) throws java.io.IOException {
        byte[] b = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }
}
