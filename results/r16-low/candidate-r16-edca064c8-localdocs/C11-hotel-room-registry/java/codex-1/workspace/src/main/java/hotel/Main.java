package hotel;

import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.PropertyNamingStrategies;
import com.fasterxml.jackson.databind.json.JsonMapper;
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
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL before starting the room service");
        }

        var json = JsonMapper.builder()
                .propertyNamingStrategy(PropertyNamingStrategies.SNAKE_CASE)
                .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .build();
        var flow = new RoomFlow(new HotelServices(servicesUrl, json));
        var registry = new Registry(List.of(flow));
        String serverAddress = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cache = env("ROOM_CACHE_DIR", ".work/blob-cache");
        String host = env("ROOM_HTTP_HOST", "127.0.0.1");
        int port = Integer.parseInt(env("ROOM_HTTP_PORT", "8080"));
        String attributeStore = env("ROOM_ATTRIBUTE_STORE", "rooms");
        var shutdownRequested = new CountDownLatch(1);
        var shutdownComplete = new CountDownLatch(1);
        Thread shutdownHook = new Thread(() -> {
            shutdownRequested.countDown();
            try {
                shutdownComplete.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }, "room-service-shutdown");
        Runtime.getRuntime().addShutdownHook(shutdownHook);
        try (BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache, 1L << 28));
             Client client = new Client(registry, blobCache, ClientOptions.newBuilder()
                     .serverAddress(serverAddress).objectMapper(json).build());
             Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                     .serverAddress(serverAddress).objectMapper(json)
                     .pull(PullWorkerOptions.newBuilder()
                             .appWorkerID("hotel-rooms-" + UUID.randomUUID())
                             .maxConcurrentTasks(32).reservedRpcTasks(4)
                             .stopDrainTimeout(Duration.ofSeconds(5)).build())
                     .build())) {
            var workerTask = new FutureTask<Void>(() -> {
                try {
                    worker.start();
                    return null;
                } finally {
                    shutdownRequested.countDown();
                }
            });
            Thread workerThread = Thread.ofPlatform().name("room-worker").start(workerTask);
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                HttpServer http = HttpServer.create(new InetSocketAddress(host, port), 0);
                var requests = Executors.newVirtualThreadPerTaskExecutor();
                try {
                    http.createContext("/rooms", new RoomController(client, flow, attributeStore, json));
                    http.setExecutor(requests);
                    http.start();
                    System.out.printf("Room controller listening on http://%s:%d%n", host,
                            http.getAddress().getPort());
                    shutdownRequested.await();
                } finally {
                    http.stop(0);
                    requests.shutdownNow();
                }
            } finally {
                worker.stop();
                workerThread.join();
            }
            workerTask.get();
        } finally {
            shutdownComplete.countDown();
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
