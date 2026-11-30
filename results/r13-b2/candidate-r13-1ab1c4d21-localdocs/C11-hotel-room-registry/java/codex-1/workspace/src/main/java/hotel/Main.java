package hotel;

import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.databind.DeserializationFeature;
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
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the supplied services base URL");
        }
        String dexAddress = env("DEX_ADDRESS", "127.0.0.1:8801");
        String bind = env("ROOM_BIND", "127.0.0.1");
        int port = Integer.parseInt(env("ROOM_PORT", "8080"));
        String storeMode = env("ROOM_ATTRIBUTE_STORE", "rooms");
        if (!storeMode.equals("rooms") && !storeMode.equals("off")) {
            throw new IllegalArgumentException("ROOM_ATTRIBUTE_STORE must be rooms or off");
        }
        ObjectMapper json = new ObjectMapper()
                .enable(JsonParser.Feature.STRICT_DUPLICATE_DETECTION)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                .enable(DeserializationFeature.FAIL_ON_NUMBERS_FOR_ENUMS)
                .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT);

        try (HotelServices services = new HotelServices(servicesUrl, json);
             BlobCache cache = BlobCache.open(new BlobCacheConfig(env("DEX_ROOM_CACHE", ".room-cache"), 64L << 20))) {
            RoomFlow flow = new RoomFlow(services);
            Registry registry = new Registry(List.of(flow));
            try (Client client = new Client(registry, cache, ClientOptions.newBuilder()
                         .serverAddress(dexAddress).objectMapper(json).build());
                 Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                         .serverAddress(dexAddress).objectMapper(json)
                         .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(24).reservedRpcTasks(4)
                                 .stopDrainTimeout(Duration.ofSeconds(3)).build())
                         .build());
                 var requests = Executors.newVirtualThreadPerTaskExecutor()) {
                CompletableFuture<Void> workerResult = new CompletableFuture<>();
                Thread workerThread = new Thread(() -> {
                    try {
                        worker.start();
                        workerResult.complete(null);
                    } catch (Throwable failure) {
                        workerResult.completeExceptionally(failure);
                    }
                }, "dex-room-worker");

                HttpServer server = HttpServer.create(new InetSocketAddress(bind, port), 0);
                server.createContext("/", new RoomController(client, flow, json, storeMode.equals("rooms")));
                server.setExecutor(requests);
                AtomicBoolean closing = new AtomicBoolean();
                Thread shutdown = new Thread(() -> {
                    if (closing.compareAndSet(false, true)) {
                        server.stop(0);
                        requests.shutdownNow();
                        worker.close();
                    }
                    try {
                        workerThread.join();
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                    }
                }, "room-shutdown");
                Runtime.getRuntime().addShutdownHook(shutdown);
                workerThread.start();
                try {
                    worker.waitPullRegistered(Duration.ofSeconds(20));
                    server.start();
                    System.out.printf("Room controller listening on http://%s:%d%n", bind, server.getAddress().getPort());
                    workerResult.get();
                } finally {
                    shutdown.run();
                }
            }
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
