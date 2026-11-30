package agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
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
        String serviceUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (serviceUrl == null || serviceUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the provided services base URL");
        }
        String dexAddress = setting("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(setting("VISA_PORT", "8080"));
        long pollSeconds = Long.parseLong(setting("VISA_CHECK_POLL_SECONDS", "60"));
        if (pollSeconds < 1 || pollSeconds > 300) {
            throw new IllegalArgumentException("VISA_CHECK_POLL_SECONDS must be between 1 and 300");
        }

        ObjectMapper json = new ObjectMapper();
        VisaFlow flow = new VisaFlow(new ConsulateServices(URI.create(serviceUrl), json),
                Duration.ofSeconds(pollSeconds));
        Registry registry = new Registry(List.of(flow));
        String cachePath = setting("DEX_CACHE_DIR", ".dex-cache");
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cachePath, 128L << 20));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(8).reservedRpcTasks(2).build())
                     .build())) {
            serve(worker, new VisaController(client, flow, json), port);
        }
    }

    private static void serve(Worker worker, VisaController controller, int port) throws Exception {
        CompletableFuture<Void> finished = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                finished.complete(null);
            } catch (Throwable failure) {
                finished.completeExceptionally(failure);
            }
        }, "dex-worker");
        workerThread.start();

        HttpServer server = null;
        ExecutorService requests = Executors.newCachedThreadPool();
        Thread stop = new Thread(() -> {
            finished.complete(null);
            try {
                workerThread.join();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }, "shutdown");
        Runtime.getRuntime().addShutdownHook(stop);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 32);
            server.createContext("/", controller::handle);
            server.setExecutor(requests);
            server.start();
            System.out.println("Visa controller listening on http://127.0.0.1:" + server.getAddress().getPort());
            finished.get();
        } finally {
            if (server != null) {
                server.stop(0);
            }
            requests.shutdownNow();
            worker.close();
            workerThread.join();
            try {
                Runtime.getRuntime().removeShutdownHook(stop);
            } catch (IllegalStateException shuttingDown) {
                // The shutdown hook is already running.
            }
        }
    }

    private static String setting(String name, String defaultValue) {
        return System.getenv().getOrDefault(name, defaultValue);
    }
}
