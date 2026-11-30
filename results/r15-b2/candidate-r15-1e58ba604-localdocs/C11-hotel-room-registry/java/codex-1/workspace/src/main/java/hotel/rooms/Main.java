package hotel.rooms;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String dexAddress = setting("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDir = setting("DEX_BLOB_CACHE_DIR", ".local/blob-cache");
        String bind = setting("ROOM_HTTP_BIND", "127.0.0.1");
        int port = Integer.parseInt(setting("ROOM_HTTP_PORT", "8080"));
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL is required");
        }

        ObjectMapper json = JsonMapper.builder()
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS)
                .build();
        try (RoomServices services = new RoomServices(servicesUrl, json);
             BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir, 64L << 20))) {
            RoomFlow flow = new RoomFlow(services);
            Registry registry = new Registry(List.of(flow));
            try (Client client = new Client(registry, cache, new ClientOptions(dexAddress, json))) {
                Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                        .serverAddress(dexAddress)
                        .objectMapper(json)
                        .pull(PullWorkerOptions.newBuilder()
                                .maxConcurrentTasks(16)
                                .reservedRpcTasks(4)
                                .build())
                        .build());
                serve(worker, new RoomController(client, flow, json), bind, port);
            }
        }
    }

    private static void serve(Worker worker, RoomController controller, String bind, int port) throws Exception {
        CompletableFuture<Void> stop = new CompletableFuture<>();
        CountDownLatch stopped = new CountDownLatch(1);
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                stop.complete(null);
            } catch (Throwable failure) {
                stop.completeExceptionally(failure);
            }
        }, "dex-room-worker");
        Thread shutdown = new Thread(() -> {
            stop.complete(null);
            try {
                stopped.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }, "room-shutdown");
        Runtime.getRuntime().addShutdownHook(shutdown);
        HttpServer server = null;
        ExecutorService executor = Executors.newVirtualThreadPerTaskExecutor();
        try {
            workerThread.start();
            worker.waitPullRegistered(Duration.ofSeconds(30));
            if (stop.isDone()) {
                stop.get();
                throw new IllegalStateException("Dex worker stopped during startup");
            }
            server = HttpServer.create(new InetSocketAddress(bind, port), 64);
            server.createContext("/rooms", controller);
            server.setExecutor(executor);
            server.start();
            System.out.printf("Room controller listening on http://%s:%d%n", bind, server.getAddress().getPort());
            stop.get();
        } finally {
            try {
                if (server != null) {
                    server.stop(0);
                }
                executor.shutdownNow();
                worker.close();
                workerThread.join();
            } finally {
                stopped.countDown();
            }
        }
    }

    private static String setting(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
