package com.example.purchaseorders;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.FutureTask;

public final class Application {
    private Application() {}

    public static void main(String[] args) throws Exception {
        run(Clock.systemUTC());
    }

    static void run(Clock clock) throws Exception {
        String address = setting("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cachePath = setting("DEX_CACHE_DIR", ".local/cache");
        int port = Integer.parseInt(setting("PORT", "8080"));
        ObjectMapper json = new ObjectMapper();
        FulfilmentService fulfilment = new FulfilmentService(System.getenv("DEX_TEST_SERVICES_URL"), json);
        PurchaseOrderFlow flow = new PurchaseOrderFlow(fulfilment, clock);
        Registry registry = new Registry(List.of(flow));

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cachePath, 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                     .build());
             PurchaseOrderController controller = new PurchaseOrderController(client, flow, clock, json, port)) {
            FutureTask<Void> runWorker = new FutureTask<>(() -> {
                worker.start();
                return null;
            });
            Thread workerThread = new Thread(runWorker, "dex-worker");
            Thread shutdown = new Thread(() -> {
                controller.close();
                worker.close();
                try {
                    workerThread.join();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                controller.start();
                runWorker.get();
            } finally {
                // If the handler is already running, it owns shutdown while the JVM exits.
                try {
                    Runtime.getRuntime().removeShutdownHook(shutdown);
                } catch (IllegalStateException shuttingDown) {
                    shutdown.join();
                }
            }
        }
    }

    private static String setting(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
