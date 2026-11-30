package shelter;

import io.superdurable.dex.*;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

/** Wires the Worker, Client and controller. Env: DEX_SERVER_ADDRESS, PORT, DEX_CACHE_DIR, DEX_TEST_SERVICES_URL. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String server = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        String cacheEnv = System.getenv("DEX_CACHE_DIR");
        Path cacheDir = cacheEnv == null ? Files.createTempDirectory("shelter-dex-cache") : Path.of(cacheEnv);
        Files.createDirectories(cacheDir);

        AtomicReference<Client> clientRef = new AtomicReference<>();
        HomeVisitFlow visitFlow = new HomeVisitFlow(VisitServiceClient.fromEnvironment());
        AdoptionApplicationFlow applicationFlow = new AdoptionApplicationFlow(clientRef::get, visitFlow);
        Registry registry = new Registry(List.<Flow<?>>of(applicationFlow, visitFlow));

        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDir.toString(), 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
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
        worker.waitPullRegistered(java.time.Duration.ofSeconds(30));

        Controller controller = new Controller(client, applicationFlow, visitFlow);
        com.sun.net.httpserver.HttpServer http = controller.listen(port);
        System.out.println("shelter adoption app listening on port " + http.getAddress().getPort());

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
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
