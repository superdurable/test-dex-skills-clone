package agency.visa;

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
import java.net.URI;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        run(VisaApplicationFlow.CHECK_LIMIT, VisaApplicationFlow.APPLICATION_LIMIT);
    }

    static void run(Duration checkLimit, Duration applicationLimit) throws Exception {
        ObjectMapper json = new ObjectMapper();
        ConsulateServices services = new ConsulateServices(URI.create(requiredEnv("DEX_TEST_SERVICES_URL")), json);
        Duration pollInterval = Duration.parse(env("VISA_POLL_INTERVAL", "PT1M"));
        VisaApplicationFlow flow = new VisaApplicationFlow(services, pollInterval, checkLimit, applicationLimit);
        Registry registry = new Registry(List.of(flow));
        String dexAddress = requiredEnv("DEX_SERVER_ADDRESS");
        int port = Integer.parseInt(env("VISA_HTTP_PORT", "8080"));
        ExecutorService httpThreads = Executors.newFixedThreadPool(64);
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(env("VISA_CACHE_DIR", ".visa-cache"), 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                     .build())) {
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
            server.setExecutor(httpThreads);
            new VisaController(client, flow, json).register(server);

            CompletableFuture<Void> stopped = new CompletableFuture<>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    stopped.complete(null);
                } catch (Throwable failure) {
                    stopped.completeExceptionally(failure);
                }
            }, "visa-dex-worker");

            Thread shutdown = new Thread(() -> {
                stopped.complete(null);
                try {
                    workerThread.join(15_000);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "visa-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server.start();
                System.out.println("Visa controller listening on http://127.0.0.1:" + server.getAddress().getPort());
                stopped.get();
            } finally {
                server.stop(0);
                httpThreads.shutdownNow();
                worker.close();
                workerThread.join();
            }
        } finally {
            httpThreads.shutdownNow();
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }

    private static String requiredEnv(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException("Set " + name);
        }
        return value;
    }
}
