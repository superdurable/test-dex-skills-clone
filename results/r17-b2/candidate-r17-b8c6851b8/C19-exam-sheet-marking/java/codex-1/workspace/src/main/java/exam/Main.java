package exam;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        String dexAddress = System.getenv().getOrDefault("DEX_ADDRESS", "127.0.0.1:8801");
        String apiHost = System.getenv().getOrDefault("MARKING_HOST", "127.0.0.1");
        int apiPort = Integer.parseInt(System.getenv().getOrDefault("MARKING_PORT", "8080"));
        String scoringUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (scoringUrl == null || scoringUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the scoring service base URL");
        }
        Path cachePath = Files.createDirectories(Path.of(
                System.getenv().getOrDefault("MARKING_CACHE_DIR", "target/marking-cache")));
        ObjectMapper json = new ObjectMapper().enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        SheetGradingFlow grading = new SheetGradingFlow(new ScoringService(scoringUrl, json));
        AtomicReference<Client> clientRef = new AtomicReference<>();
        MarkingSessionFlow sessions = new MarkingSessionFlow(clientRef::get, grading);
        Registry registry = new Registry(List.of(sessions, grading));
        CompletableFuture<Void> shutdownFinished = new CompletableFuture<>();

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cachePath.toString(), 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder()
                             .appWorkerID("exam-marking-" + UUID.randomUUID())
                             .maxConcurrentTasks(32)
                             .reservedRpcTasks(6)
                             .build())
                     .build())) {
            clientRef.set(client);
            CompletableFuture<Void> workerResult = new CompletableFuture<>();
            CompletableFuture<Void> shutdown = new CompletableFuture<>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    workerResult.complete(null);
                } catch (Throwable failure) {
                    workerResult.completeExceptionally(failure);
                }
            }, "marking-dex-worker");
            Thread shutdownHook = new Thread(() -> {
                shutdown.complete(null);
                shutdownFinished.join();
            }, "marking-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdownHook);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                MarkingController marking = new MarkingController(client, sessions, grading, json);
                try (MarkingHttpApi api = new MarkingHttpApi(new InetSocketAddress(apiHost, apiPort), json, marking)) {
                    api.start();
                    System.out.printf("Marking API listening on http://%s:%d%n", apiHost, api.port());
                    CompletableFuture.anyOf(shutdown, workerResult).get();
                }
            } finally {
                worker.close();
                workerThread.join();
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw interrupted;
        } finally {
            shutdownFinished.complete(null);
        }
    }
}
