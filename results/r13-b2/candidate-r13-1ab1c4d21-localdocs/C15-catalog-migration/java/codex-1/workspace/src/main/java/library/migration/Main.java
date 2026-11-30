package library.migration;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper()
            .disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES);

    private Main() {}

    public static void main(String[] args) {
        try {
            int exitCode = run(args);
            if (exitCode != 0) {
                System.exit(exitCode);
            }
        } catch (Exception failure) {
            System.err.println(failure.getMessage());
            System.exit(1);
        }
    }

    private static int run(String[] args) throws Exception {
        int expected = args.length == 0 ? -1 : switch (args[0]) {
            case "worker" -> 1;
            case "start" -> 3;
            case "status", "wait" -> 2;
            default -> -1;
        };
        if (args.length != expected) {
            System.err.println("Usage: migration worker | start MIGRATION_NUMBER BRANCH_ID"
                    + " | status MIGRATION_NUMBER | wait MIGRATION_NUMBER");
            return 2;
        }

        boolean serve = args[0].equals("worker");
        String address = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        Path data = Path.of(System.getenv().getOrDefault("MIGRATION_DATA_DIR", ".migration-data"));
        CatalogMigration flow = new CatalogMigration(
                serve ? new CatalogServices(requiredEnv("DEX_TEST_SERVICES_URL"), JSON) : null,
                serve ? new PageSpool(data.resolve("pages"), JSON) : null);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        Path cache = Files.createDirectories(data.resolve("cache-" + ProcessHandle.current().pid()));
        try (BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache.toString(), 32L << 20))) {
            if (serve) {
                runWorker(registry, blobCache, address);
                return 0;
            }
            try (Client client = new Client(registry, blobCache, new ClientOptions(address))) {
                var controller = new MigrationController(client, flow);
                switch (args[0]) {
                    case "start" -> print(controller.start(args[1], args[2]));
                    case "status" -> print(controller.status(args[1]));
                    case "wait" -> {
                        var completion = controller.awaitCompletion(args[1]);
                        print(completion);
                        return completion.state().status() == FlowStatus.COMPLETED ? 0 : 1;
                    }
                    default -> throw new IllegalStateException("Unexpected command " + args[0]);
                }
            }
        }
        return 0;
    }

    private static void runWorker(Registry registry, BlobCache blobCache, String address) throws Exception {
        try (Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(address)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build())) {
            var stopped = new CompletableFuture<Void>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                    stopped.complete(null);
                } catch (Throwable failure) {
                    stopped.completeExceptionally(failure);
                }
            }, "dex-worker");
            workerThread.start();
            Thread shutdown = new Thread(() -> {
                worker.close();
                try {
                    workerThread.join();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "migration-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                System.out.println("Migration worker ready. PID " + ProcessHandle.current().pid());
                stopped.get();
            } finally {
                Runtime.getRuntime().removeShutdownHook(shutdown);
            }
        }
    }

    private static void print(Object result) throws Exception {
        System.out.println(JSON.writeValueAsString(result));
    }

    private static String requiredEnv(String key) {
        String value = System.getenv(key);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException("Set " + key + " before running the worker");
        }
        return value;
    }
}
