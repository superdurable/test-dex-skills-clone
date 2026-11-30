package org.library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.library.migration.Dtos.*;

/**
 * Minimal controller.
 *   POST /migrations            {"migrationNumber":"M1","branchId":"north"}  start (idempotent per number)
 *   GET  /migrations/{number}   progress: status, recordsRead, recordsWritten, finished report
 * Env: DEX_SERVER_ADDRESS (host:port of Dex), DEX_TEST_SERVICES_URL, PORT (default 8080).
 */
public class Main {
    static final ObjectMapper MAPPER = new ObjectMapper();

    static String flowId(String migrationNumber) {
        return "migration-" + migrationNumber;
    }

    public static void main(String[] args) throws Exception {
        String dexAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is required");
        }
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));

        CatalogMigrationFlow flow = new CatalogMigrationFlow(new CatalogServices(servicesUrl));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("migration-blobs").toString(), 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(8).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(dexAddress));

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

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/migrations", ex -> {
            try {
                handle(ex, client, flow);
            } catch (Exception e) {
                send(ex, 500, Map.of("error", String.valueOf(e)));
            }
        });
        server.start();
        System.out.println("controller listening on " + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(0);
            try {
                worker.close();
                workerThread.join();
                client.close();
                blobCache.close();
            } catch (Exception ignored) {
            }
        }));
        workerResult.get(); // fail the process if the worker dies
    }

    static void handle(HttpExchange ex, Client client, CatalogMigrationFlow flow) throws Exception {
        String path = ex.getRequestURI().getPath();
        if (path.equals("/migrations") && ex.getRequestMethod().equals("POST")) {
            MigrationRequest req = MAPPER.readValue(ex.getRequestBody(), MigrationRequest.class);
            if (req.migrationNumber() == null || req.migrationNumber().isBlank()
                    || req.branchId() == null || req.branchId().isBlank()) {
                send(ex, 400, Map.of("error", "migrationNumber and branchId are required"));
                return;
            }
            String id = flowId(req.migrationNumber());
            // Same migration number => same request ID, so a repeated start returns the same run.
            String runId = client.startFlow(flow, id, req, StartFlowOptions.newBuilder()
                    .requestId("start-" + id)
                    .ignoreAlreadyStarted(true)
                    .build());
            send(ex, 202, Map.of("migrationNumber", req.migrationNumber(), "flowId", id, "runId", runId));
        } else if (path.startsWith("/migrations/") && ex.getRequestMethod().equals("GET")) {
            String number = path.substring("/migrations/".length());
            String id = flowId(number);
            try {
                FlowInfo info = client.describeFlow(id);
                AttributeValues v = client.getAttributes(id, flow.recordsRead, flow.recordsWritten, flow.readingFinished);
                Map<String, Object> out = new LinkedHashMap<>();
                out.put("migrationNumber", number);
                out.put("status", info.getStatus().name());
                out.put("recordsRead", v.get(flow.recordsRead).orElse(0L));
                out.put("recordsWritten", v.get(flow.recordsWritten).orElse(0L));
                out.put("readingFinished", v.get(flow.readingFinished).orElse(false));
                out.put("finished", info.getStatus() == FlowStatus.COMPLETED);
                send(ex, 200, out);
            } catch (FlowNotFoundException e) {
                send(ex, 404, Map.of("error", "unknown migration " + number));
            }
        } else {
            send(ex, 404, Map.of("error", "not found"));
        }
    }

    static void send(HttpExchange ex, int code, Object body) throws IOException {
        byte[] bytes = MAPPER.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }
}
