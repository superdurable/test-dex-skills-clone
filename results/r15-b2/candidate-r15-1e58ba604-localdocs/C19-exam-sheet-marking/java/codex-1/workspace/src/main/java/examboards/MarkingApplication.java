package examboards;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicReference;

public final class MarkingApplication {
    private MarkingApplication() {}

    public static void main(String[] args) throws Exception {
        String scoringBase = System.getenv("DEX_TEST_SERVICES_URL");
        if (scoringBase == null || scoringBase.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the provided scoring service");
        }
        String address = setting("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDir = setting("DEX_CACHE_DIR", ".dex-cache");
        int port = Integer.parseInt(setting("MARKING_PORT", "8080"));
        Files.createDirectories(Path.of(cacheDir));

        ObjectMapper json = new ObjectMapper();
        GradingJobFlow grading = new GradingJobFlow(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(15)).build(), json, scoringBase);
        AtomicReference<Client> clientRef = new AtomicReference<>();
        MarkingSessionFlow marking = new MarkingSessionFlow(clientRef::get, grading);
        Registry registry = new Registry(List.<Flow<?>>of(marking, grading));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir, 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(64).reservedRpcTasks(8).build())
                     .build());
             var requests = Executors.newVirtualThreadPerTaskExecutor()) {
            clientRef.set(client);
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
            server.setExecutor(requests);
            new MarkingController(client, marking, grading, json).register(server);
            Thread shutdown = new Thread(() -> {
                server.stop(0);
                worker.close();
            }, "marking-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            FutureTask<Void> workerResult = new FutureTask<>(worker::start, null);
            Thread workerThread = Thread.ofPlatform().name("dex-worker").unstarted(workerResult);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server.start();
                System.out.println("Marking controller listening on http://127.0.0.1:" + server.getAddress().getPort());
                workerResult.get();
            } finally {
                server.stop(0);
                worker.close();
                workerThread.join();
            }
        }
    }

    private static String setting(String variable, String fallback) {
        return System.getenv().getOrDefault(variable, fallback);
    }
}
