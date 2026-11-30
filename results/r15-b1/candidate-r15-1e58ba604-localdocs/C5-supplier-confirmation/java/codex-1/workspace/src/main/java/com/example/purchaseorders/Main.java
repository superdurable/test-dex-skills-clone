package com.example.purchaseorders;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String dexAddress = setting("DEX_ADDRESS", "127.0.0.1:8801");
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is required");
        }
        int port = Integer.parseInt(setting("PORT", "8080"));
        Path cachePath = Path.of(setting("DEX_CACHE_DIR", ".local/blob-cache"));
        Files.createDirectories(cachePath);

        ObjectMapper json = new ObjectMapper();
        PurchaseOrderFlow flow = new PurchaseOrderFlow(new FulfilmentService(servicesUrl, json));
        Registry registry = new Registry(List.of(flow));
        WorkerOptions.Builder workerOptions = WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build());
        Path definition = Path.of("target", "fdg", "PurchaseOrderFlow.json");
        if (Files.isRegularFile(definition)) {
            workerOptions.flowDefinitionPaths(List.of(definition));
        }

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cachePath.toString(), 128L << 20));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, workerOptions.build())) {
            ExecutorService executor = Executors.newFixedThreadPool(16);
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
            server.createContext("/purchase-orders", new PurchaseOrderController(client, flow, json));
            server.setExecutor(executor);

            CompletableFuture<Void> stopped = new CompletableFuture<>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    stopped.complete(null);
                } catch (Throwable failure) {
                    stopped.completeExceptionally(failure);
                }
            }, "dex-worker");
            Thread mainThread = Thread.currentThread();
            Runtime.getRuntime().addShutdownHook(new Thread(() -> {
                stopped.complete(null);
                try {
                    mainThread.join(Duration.ofSeconds(30).toMillis());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "shutdown"));
            boolean serving = false;
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server.start();
                serving = true;
                System.out.println("Purchase order controller listening on http://127.0.0.1:"
                        + server.getAddress().getPort() + " (PID " + ProcessHandle.current().pid() + ")");
                stopped.get();
            } finally {
                server.stop(serving ? 2 : 0);
                executor.shutdownNow();
                worker.close();
                workerThread.join();
            }
        }
    }

    private static String setting(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
