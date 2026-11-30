package com.library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;

/**
 * Minimal controller. Routes:
 *   POST /migrations          {"migrationNumber":7,"branchId":"north"}  start (idempotent per migration number)
 *   GET  /migrations/{number}                                           records read, records written, status
 * The only user action is starting a migration; progress is read from committed Attributes.
 */
public class MigrationController implements AutoCloseable {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final MigrationFlow flow;
    private final Client client;
    private final Worker worker;
    private final BlobCache blobCache;
    private final Thread workerThread;
    private final HttpServer http;

    public MigrationController(String dexAddress, Path cacheDir, int port, MigrationFlow flow) throws Exception {
        this.flow = flow;
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        Files.createDirectories(cacheDir);
        this.blobCache = BlobCache.open(new BlobCacheConfig(cacheDir.toString(), 1L << 30));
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
            } catch (Throwable failure) {
                workerResult.completeExceptionally(failure);
            }
        }, "dex-worker");
        workerThread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (Exception failure) {
            close();
            throw failure;
        }
        this.http = HttpServer.create(new InetSocketAddress(port), 0);
        http.createContext("/migrations", this::route);
        http.start();
    }

    static String flowIdFor(long migrationNumber) {
        return "migration-" + migrationNumber;
    }

    private void route(HttpExchange ex) throws IOException {
        try {
            String path = ex.getRequestURI().getPath();
            if ("POST".equals(ex.getRequestMethod()) && path.equals("/migrations")) {
                start(ex);
            } else if ("GET".equals(ex.getRequestMethod()) && path.startsWith("/migrations/")) {
                progress(ex, path.substring("/migrations/".length()));
            } else {
                reply(ex, 404, Map.of("error", "not found"));
            }
        } catch (Exception failure) {
            failure.printStackTrace();
            reply(ex, 500, Map.of("error", "internal error"));
        }
    }

    private void start(HttpExchange ex) throws IOException {
        MigrationFlow.MigrationRequest request;
        try {
            request = JSON.readValue(ex.getRequestBody(), MigrationFlow.MigrationRequest.class);
        } catch (IOException bad) {
            reply(ex, 400, Map.of("error", "invalid body"));
            return;
        }
        if (request.migrationNumber() <= 0 || request.branchId() == null || request.branchId().isBlank()) {
            reply(ex, 400, Map.of("error", "migrationNumber and branchId are required"));
            return;
        }
        String flowId = flowIdFor(request.migrationNumber());
        try {
            // Stable request ID: a repeated start of the same migration is accepted without a second run.
            String runId = client.startFlow(flow, flowId, request, StartFlowOptions.newBuilder()
                    .requestId(flowId)
                    .ignoreAlreadyStarted(true)
                    .build());
            reply(ex, 202, Map.of("flowId", flowId, "runId", runId));
        } catch (FlowAlreadyStartedException conflict) {
            reply(ex, 409, Map.of("error", "migration number already used by another request"));
        }
    }

    private void progress(HttpExchange ex, String number) throws IOException {
        long migrationNumber;
        try {
            migrationNumber = Long.parseLong(number);
        } catch (NumberFormatException bad) {
            reply(ex, 400, Map.of("error", "invalid migration number"));
            return;
        }
        try {
            AttributeValues values = client.getAttributes(flowIdFor(migrationNumber),
                    flow.migrationStatus, flow.recordsRead, flow.recordsWritten, flow.readComplete);
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("migrationNumber", migrationNumber);
            out.put("status", values.get(flow.migrationStatus).orElse("starting"));
            out.put("recordsRead", values.get(flow.recordsRead).orElse(0L));
            out.put("recordsWritten", values.get(flow.recordsWritten).orElse(0L));
            out.put("readComplete", values.get(flow.readComplete).orElse(false));
            reply(ex, 200, out);
        } catch (FlowNotFoundException missing) {
            reply(ex, 404, Map.of("error", "unknown migration"));
        }
    }

    private static void reply(HttpExchange ex, int status, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }

    @Override
    public void close() throws InterruptedException {
        if (http != null) http.stop(0);
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }

    public static void main(String[] args) throws Exception {
        String dex = Optional.ofNullable(System.getenv("DEX_SERVER_ADDRESS")).orElse("127.0.0.1:8801");
        int port = Integer.parseInt(Optional.ofNullable(System.getenv("PORT")).orElse("8080"));
        MigrationFlow flow = new MigrationFlow(OldCatalogExport.fixed(), NewCatalog.fixed());
        MigrationController controller = new MigrationController(dex, Path.of("build", "blobcache"), port, flow);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            try { controller.close(); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }));
        Thread.currentThread().join();
    }
}
