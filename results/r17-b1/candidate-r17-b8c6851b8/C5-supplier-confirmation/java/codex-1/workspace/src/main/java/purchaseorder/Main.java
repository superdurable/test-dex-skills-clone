package purchaseorder;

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
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class Main {
    public static void main(String[] args) throws Exception {
        String dexAddress = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDirectory = env("DEX_BLOB_CACHE_DIR", ".dex-cache");
        String bind = env("HTTP_BIND_ADDRESS", "127.0.0.1");
        int port = Integer.parseInt(env("PORT", "8080"));
        ObjectMapper json = new ObjectMapper();
        PurchaseOrderFlow flow = new PurchaseOrderFlow(
                new FulfilmentService(System.getenv("DEX_TEST_SERVICES_URL"), json), Clock.systemUTC());
        Registry registry = new Registry(List.of(flow));

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 64L << 20));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                     .build())) {
            CompletableFuture<Void> workerResult = new CompletableFuture<>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    workerResult.complete(null);
                } catch (Throwable failure) {
                    workerResult.completeExceptionally(failure);
                }
            }, "dex-worker");
            workerThread.start();

            try {
                worker.waitPullRegistered(Duration.ofSeconds(20));
                HttpServer http = HttpServer.create(new InetSocketAddress(bind, port), 0);
                ExecutorService requests = Executors.newFixedThreadPool(16);
                http.setExecutor(requests);
                http.createContext("/", new PurchaseOrderController(flow, client, json));
                Thread shutdown = new Thread(() -> {
                    http.stop(1);
                    requests.shutdown();
                    worker.close();
                }, "purchase-order-shutdown");
                Runtime.getRuntime().addShutdownHook(shutdown);
                try {
                    http.start();
                    System.out.println("Purchase order controller listening on " + http.getAddress());
                    workerResult.get();
                } finally {
                    http.stop(0);
                    requests.shutdownNow();
                }
            } finally {
                worker.close();
                workerThread.join();
            }
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
