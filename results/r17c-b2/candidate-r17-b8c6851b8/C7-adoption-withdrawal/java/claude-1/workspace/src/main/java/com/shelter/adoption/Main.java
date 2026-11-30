package com.shelter.adoption;

import io.superdurable.dex.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Wires the Dex Worker and Client, then serves the controller.
 * Environment: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (required),
 * PORT (default 8080), DEX_CACHE_DIR (default a temp directory).
 */
public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String server = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        String cacheEnv = System.getenv("DEX_CACHE_DIR");
        Path cacheDir = cacheEnv == null ? Files.createTempDirectory("adoption-dex-cache") : Path.of(cacheEnv);
        Files.createDirectories(cacheDir);

        VisitServiceClient visitService = VisitServiceClient.fromEnvironment();
        AtomicReference<Client> clientRef = new AtomicReference<>();
        HomeVisitFlow homeVisitFlow = new HomeVisitFlow(visitService);
        AdoptionApplicationFlow applicationFlow =
                new AdoptionApplicationFlow(clientRef::get, homeVisitFlow, visitService);

        Registry registry = new Registry(List.<Flow<?>>of(applicationFlow, homeVisitFlow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDir.toString(), 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(server));
        clientRef.set(client);

        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
            }
        }, "dex-worker");
        workerThread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        Controller controller = new Controller(client, applicationFlow, homeVisitFlow);
        var http = controller.serve(port);
        System.out.println("adoption service listening on port " + port);

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1); // stop admitting requests first
            try {
                worker.close();
                workerThread.join();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            client.close();
            blobCache.close();
        }));
        workerResult.join(); // fails the process if the Worker dies
    }
}
