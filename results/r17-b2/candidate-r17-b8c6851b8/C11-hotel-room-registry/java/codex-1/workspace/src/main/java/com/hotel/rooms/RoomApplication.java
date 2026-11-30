package com.hotel.rooms;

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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class RoomApplication {
    private RoomApplication() {}

    public static void main(String[] args) throws Exception {
        ObjectMapper mapper = new ObjectMapper().enable(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY);
        String providers = System.getenv("DEX_TEST_SERVICES_URL");
        if (providers == null || providers.isBlank()) {
            throw new IllegalArgumentException("DEX_TEST_SERVICES_URL is required");
        }
        RoomFlow flow = new RoomFlow(new HotelServices(providers, mapper));
        Registry registry = new Registry(List.of(flow));
        String dexAddress = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(env("ROOM_HTTP_PORT", "8080"));
        String bind = env("ROOM_HTTP_BIND", "127.0.0.1");
        var cacheConfig = new BlobCacheConfig(env("ROOM_BLOB_CACHE", "./room-worker-cache"), 256L << 20);

        CompletableFuture<Void> workerExit = new CompletableFuture<>();
        CountDownLatch closed = new CountDownLatch(1);
        ExecutorService requests = Executors.newCachedThreadPool();
        try (BlobCache cache = BlobCache.open(cacheConfig);
             Client client = new Client(registry, cache, new ClientOptions(dexAddress, mapper));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(dexAddress)
                     .objectMapper(mapper)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).reservedRpcTasks(4).build())
                     .build())) {
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    workerExit.complete(null);
                } catch (Throwable failure) {
                    workerExit.completeExceptionally(failure);
                }
            }, "dex-worker");
            workerThread.start();

            Thread shutdown = new Thread(() -> {
                workerExit.complete(null);
                try {
                    closed.await();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "room-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                HttpServer http = HttpServer.create(new InetSocketAddress(bind, port), 0);
                try {
                    var controller = new RoomController(client, flow, mapper, env("DEX_ROOM_ATTRIBUTE_STORE", ""));
                    http.createContext("/rooms", controller::handle);
                    http.setExecutor(requests);
                    http.start();
                    System.out.printf("Room controller listening on %s:%d (PID %d)%n",
                            bind, http.getAddress().getPort(), ProcessHandle.current().pid());
                    workerExit.get();
                } finally {
                    http.stop(0);
                }
            } finally {
                requests.shutdownNow();
                worker.close();
                workerThread.join();
            }
        } finally {
            closed.countDown();
        }
    }

    private static String env(String name, String fallback) {
        return System.getenv().getOrDefault(name, fallback);
    }
}
