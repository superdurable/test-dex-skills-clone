package visa;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;

public final class Main {
    public static void main(String[] args) throws Exception {
        String servicesUrl = Objects.requireNonNull(System.getenv("DEX_TEST_SERVICES_URL"),
                "Set DEX_TEST_SERVICES_URL to the provided services base URL");
        String address = environment("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDir = environment("DEX_CACHE_DIR", ".dex-cache");
        int port = Integer.parseInt(environment("VISA_PORT", "8080"));
        run(address, cacheDir, new Services(servicesUrl), VisaApplicationFlow.Timing.PRODUCTION, port);
    }

    static void run(String address, String cacheDir, Services services, VisaApplicationFlow.Timing timing, int port)
            throws Exception {
        var flow = new VisaApplicationFlow(services, timing);
        var registry = new Registry(List.<Flow<?>>of(flow));
        try (var cache = BlobCache.open(new BlobCacheConfig(cacheDir, 256L << 20));
             var client = new Client(registry, cache, new ClientOptions(address));
             var worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                     .build())) {
            var workerResult = new CompletableFuture<Void>();
            Thread thread = new Thread(() -> {
                try {
                    worker.start();
                    workerResult.complete(null);
                } catch (Throwable failure) {
                    workerResult.completeExceptionally(failure);
                }
            }, "visa-dex-worker");
            thread.start();
            Thread shutdown = new Thread(worker::close, "visa-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                try (var api = new VisaHttpApi(new VisaController(client, flow), port)) {
                    System.out.println("Visa controller listening on http://127.0.0.1:" + api.port());
                    workerResult.get();
                }
            } finally {
                try {
                    Runtime.getRuntime().removeShutdownHook(shutdown);
                } catch (IllegalStateException shuttingDown) {
                    // The hook is already running.
                }
                worker.close();
                thread.join();
            }
        }
    }

    static String environment(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
