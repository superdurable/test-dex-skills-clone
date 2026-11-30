package shelter;

import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;

import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String serverAddress = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String listen = env("SHELTER_HTTP_HOST", "127.0.0.1");
        int port = Integer.parseInt(env("SHELTER_HTTP_PORT", "8080"));
        Path cachePath = Files.createDirectories(Path.of(env("SHELTER_DEX_CACHE_DIR", ".dex-cache")));
        String serviceUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (serviceUrl == null || serviceUrl.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL is required");
        }

        var clientRef = new AtomicReference<Client>();
        var visits = new HomeVisitFlow(new VisitService(serviceUrl));
        var adoptions = new AdoptionFlow(visits, clientRef::get);
        var registry = new Registry(List.<Flow<?>>of(adoptions, visits));
        var executor = Executors.newFixedThreadPool(16);
        HttpServer http = HttpServer.create(new InetSocketAddress(listen, port), 0);
        Thread applicationThread = Thread.currentThread();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            if (!applicationThread.isAlive()) return;
            applicationThread.interrupt();
            try {
                applicationThread.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }, "shelter-shutdown"));
        try (var cache = BlobCache.open(new BlobCacheConfig(cachePath.toString(), 128L << 20));
             var client = new Client(registry, cache, new ClientOptions(serverAddress));
             var worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(serverAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            clientRef.set(client);
            var workerFailure = new AtomicReference<Throwable>();
            var thread = new Thread(() -> {
                try {
                    worker.start();
                } catch (Throwable failure) {
                    workerFailure.set(failure);
                }
            }, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                http.createContext("/", new ShelterController(client, adoptions, visits));
                http.setExecutor(executor);
                http.start();
                System.out.printf("Shelter controller listening on http://%s:%d%n", listen, http.getAddress().getPort());
                thread.join();
                if (workerFailure.get() != null) {
                    throw new IllegalStateException("Dex Worker stopped with an error", workerFailure.get());
                }
            } catch (InterruptedException shutdown) {
                // Resource shutdown below drains the Worker before closing the Client.
            } finally {
                http.stop(1);
                executor.shutdownNow();
                worker.close();
                thread.join();
            }
        }
    }

    private static String env(String key, String fallback) {
        String value = System.getenv(key);
        return value == null || value.isBlank() ? fallback : value;
    }
}
