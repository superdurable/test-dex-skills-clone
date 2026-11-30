package warehouse;

import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        var environment = System.getenv();
        String warehouseUrl = Objects.requireNonNull(environment.get("DEX_TEST_SERVICES_URL"),
                "Set DEX_TEST_SERVICES_URL to the warehouse service base URL.");
        String dexAddress = environment.getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDir = environment.getOrDefault("DEX_CACHE_DIR", ".dex/cache");
        int port = Integer.parseInt(environment.getOrDefault("TRANSFER_PORT", "8080"));

        TransferFlow flow = new TransferFlow(new WarehouseClient(URI.create(warehouseUrl)));
        Registry registry = new Registry(List.of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir, 128L * 1024 * 1024));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress).build())) {
            run(worker, new TransferController(client, flow), port);
        }
    }

    private static void run(Worker worker, TransferController controller, int port) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        var httpThreads = Executors.newFixedThreadPool(8);
        server.setExecutor(httpThreads);
        server.createContext("/transfers", controller::handle);
        var workerResult = new CompletableFuture<Void>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (RuntimeException | Error failure) {
                workerResult.completeExceptionally(failure);
            }
        }, "dex-worker");

        var shutdownRequested = new CompletableFuture<Void>();
        Thread applicationThread = Thread.currentThread();
        Thread shutdownHook = new Thread(() -> {
            shutdownRequested.complete(null);
            try {
                applicationThread.join();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }, "transfer-shutdown");

        Runtime.getRuntime().addShutdownHook(shutdownHook);
        workerThread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
            server.start();
            System.out.println("Transfer controller listening on http://127.0.0.1:"
                    + server.getAddress().getPort());
            CompletableFuture.anyOf(workerResult, shutdownRequested).get();
        } finally {
            server.stop(1);
            httpThreads.shutdownNow();
            worker.stop();
            workerThread.join();
            try {
                Runtime.getRuntime().removeShutdownHook(shutdownHook);
            } catch (IllegalStateException shuttingDown) {
                // The JVM has already started this hook.
            }
        }
    }
}
