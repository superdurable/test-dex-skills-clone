package org.library.migration;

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
import java.util.concurrent.Executors;
import java.util.concurrent.TimeoutException;
import org.library.migration.Dtos.MigrationRequest;

/**
 * Worker + minimal HTTP controller.
 *   POST /migrations                 {"migrationNumber":7,"branchId":"north"}  start (idempotent)
 *   GET  /migrations/{number}        read state: counts read / written, status
 *   POST /migrations/{number}/cancel stop the migration
 * Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL, PORT (default 8080).
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dexAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));

        MigrationFlow flow = new MigrationFlow(new CatalogGateway(services));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(
                Files.createTempDirectory("migration-blobs").toString(), 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(dexAddress));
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

        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.setExecutor(Executors.newFixedThreadPool(8));
        server.createContext("/migrations", ex -> handle(ex, flow, client));
        server.start();
        System.out.println("controller listening on " + server.getAddress().getPort());

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                worker.close();
                workerThread.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            client.close();
            blobCache.close();
        }));
    }

    static String flowId(long number) {
        return "migration-" + number;
    }

    static void handle(HttpExchange ex, MigrationFlow flow, Client client) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            if (p.length == 1 && method.equals("POST")) {
                JsonNode body = JSON.readTree(ex.getRequestBody());
                if (body == null || !body.hasNonNull("migrationNumber") || !body.hasNonNull("branchId")) {
                    send(ex, 400, error("migrationNumber and branchId are required"));
                    return;
                }
                long number = body.get("migrationNumber").asLong();
                String branch = body.get("branchId").asText();
                String id = flowId(number);
                try {
                    // Same migration number + branch = same logical start: retries return the same run.
                    String runId = client.startFlow(flow, id, new MigrationRequest(number, branch),
                            StartFlowOptions.newBuilder()
                                    .requestId(id + "/" + branch)
                                    .ignoreAlreadyStarted(true)
                                    .build());
                    ObjectNode out = JSON.createObjectNode();
                    out.put("flowId", id).put("runId", runId);
                    send(ex, 202, out);
                } catch (FlowAlreadyStartedException e) {
                    send(ex, 409, error("migration " + number + " already exists for another request"));
                }
            } else if (p.length == 2 && method.equals("GET")) {
                send(ex, 200, state(flow, client, Long.parseLong(p[1])));
            } else if (p.length == 3 && p[2].equals("cancel") && method.equals("POST")) {
                try {
                    client.stopFlow(flowId(Long.parseLong(p[1])));
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException already) {
                    // already stopped
                }
                send(ex, 200, state(flow, client, Long.parseLong(p[1])));
            } else {
                send(ex, 404, error("not found"));
            }
        } catch (FlowNotFoundException e) {
            send(ex, 404, error("migration not found"));
        } catch (NumberFormatException e) {
            send(ex, 400, error("bad migration number"));
        } catch (Exception e) {
            e.printStackTrace();
            send(ex, 500, error(String.valueOf(e.getMessage())));
        }
    }

    static ObjectNode state(MigrationFlow flow, Client client, long number) {
        String id = flowId(number);
        FlowInfo info = client.describeFlow(id);
        AttributeValues v = client.getAttributes(id, flow.branchId, flow.status, flow.recordsRead,
                flow.recordsWritten, flow.pagesRead, flow.pagesWritten, flow.readingDone);
        ObjectNode out = JSON.createObjectNode();
        out.put("migrationNumber", number);
        v.get(flow.branchId).ifPresent(b -> out.put("branchId", b));
        out.put("flowStatus", String.valueOf(info.getStatus()));
        out.put("status", v.get(flow.status).orElse("STARTING"));
        out.put("recordsRead", v.get(flow.recordsRead).orElse(0L));
        out.put("recordsWritten", v.get(flow.recordsWritten).orElse(0L));
        out.put("pagesRead", v.get(flow.pagesRead).orElse(0L));
        out.put("pagesWritten", v.get(flow.pagesWritten).orElse(0L));
        out.put("readingFinished", v.get(flow.readingDone).orElse(false));
        return out;
    }

    static ObjectNode error(String msg) {
        return JSON.createObjectNode().put("error", msg);
    }

    static void send(HttpExchange ex, int code, JsonNode body) throws IOException {
        byte[] b = JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }
}
