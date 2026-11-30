package warehouse;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;

public final class Main {
    public static void main(String[] args) throws Exception {
        Map<String, String> env = System.getenv();
        String warehouseUrl = env.get("DEX_TEST_SERVICES_URL");
        if (warehouseUrl == null || warehouseUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL before starting the app");
        }

        String dexAddress = env.getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDirectory = env.getOrDefault("TRANSFER_CACHE_DIR", ".run/blob-cache");
        int port = Integer.parseInt(env.getOrDefault("TRANSFER_HTTP_PORT", "8080"));
        ObjectMapper json = new ObjectMapper()
                .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
        try (HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build()) {
            WarehouseClient warehouse = new WarehouseClient(warehouseUrl, http, json);
            TransferFlow flow = new TransferFlow(warehouse,
                    verificationBudget(env.get("TRANSFER_TEST_FORWARD_SECONDS"), TransferFlow.FORWARD_BUDGET),
                    verificationBudget(env.get("TRANSFER_TEST_REVERSAL_SECONDS"), TransferFlow.REVERSAL_BUDGET));
            run(dexAddress, cacheDirectory, port, json, flow);
        }
    }

    private static void run(String dexAddress, String cacheDirectory, int port, ObjectMapper json,
                            TransferFlow flow) throws Exception {
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 64L << 20));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                    .serverAddress(dexAddress)
                    .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                    .build());
            HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
            server.createContext("/transfers", new TransferController(client, flow, json));
            server.setExecutor(executor);
            FutureTask<Void> workerResult = new FutureTask<>(() -> {
                worker.start();
                return null;
            });
            Thread workerThread = Thread.ofPlatform().name("dex-worker").unstarted(workerResult);
            Thread shutdown = new Thread(() -> {
                server.stop(1);
                worker.close();
                try {
                    workerThread.join(Duration.ofSeconds(55));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }, "transfer-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server.start();
                System.out.println("Transfer API listening on " + server.getAddress());
                workerResult.get();
            } catch (ExecutionException e) {
                throw new IllegalStateException("Dex Worker stopped with an error", e.getCause());
            } finally {
                server.stop(0);
                worker.close();
                workerThread.join();
            }
        }
    }

    private static Duration verificationBudget(String seconds, Duration standard) {
        if (seconds == null) {
            return standard;
        }
        Duration budget = Duration.ofSeconds(Long.parseLong(seconds));
        if (budget.isZero() || budget.isNegative() || budget.compareTo(standard) > 0) {
            throw new IllegalArgumentException("Verification budget must be positive and within the production budget");
        }
        return budget;
    }
}
