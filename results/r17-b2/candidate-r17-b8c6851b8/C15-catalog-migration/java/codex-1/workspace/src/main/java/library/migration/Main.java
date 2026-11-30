package library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.FutureTask;

public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper();

    private Main() {}

    public static void main(String[] args) {
        try {
            run(args);
        } catch (Exception failure) {
            System.err.println(failure.getMessage());
            System.exit(1);
        }
    }

    private static void run(String[] args) throws Exception {
        if (!validCommand(args)) {
            throw new IllegalArgumentException(
                    "Usage: catalog-migration worker | start MIGRATION BRANCH | status MIGRATION | wait MIGRATION [SECONDS]");
        }
        String address = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        Path data = Path.of(System.getenv().getOrDefault("MIGRATION_DATA_DIR", ".migration"));
        if ("worker".equals(args[0])) {
            runWorker(address, data);
            return;
        }
        CatalogMigration flow = CatalogMigration.clientDefinition();
        try (BlobCache cache = openCache(data.resolve("client-cache"));
             Client client = new Client(registry(flow), cache, new ClientOptions(address))) {
            MigrationController controller = new MigrationController(client, flow);
            Object response = switch (args[0]) {
                case "start" -> controller.start(args[1], args[2]);
                case "status" -> controller.status(args[1]);
                case "wait" -> controller.await(args[1], waitDuration(args));
                default -> throw new IllegalStateException("Unknown controller command");
            };
            System.out.println(JSON.writeValueAsString(response));
        }
    }

    private static void runWorker(String address, Path data) throws Exception {
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the catalog services base URL");
        }
        CatalogServices catalogs = new CatalogServices(servicesUrl);
        Files.createDirectories(data);
        try (PageSpool spool = new PageSpool(data.resolve("export-spool.sqlite"));
             BlobCache cache = openCache(data.resolve("worker-cache"))) {
            var flow = new CatalogMigration(catalogs, spool);
            var options = WorkerOptions.newBuilder()
                    .serverAddress(address)
                    .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                    .build();
            Worker worker = new Worker(registry(flow), cache, options);
            var completion = new FutureTask<Void>(() -> {
                worker.start();
                return null;
            });
            Thread workerThread = new Thread(completion, "dex-worker");
            var stopWorker = new FutureTask<Void>(() -> {
                worker.close();
                workerThread.join();
                return null;
            });
            Thread shutdown = new Thread(stopWorker, "migration-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                System.out.println("Catalog migration worker ready at " + address);
                completion.get();
            } finally {
                stopWorker.run();
                stopWorker.get();
                try {
                    Runtime.getRuntime().removeShutdownHook(shutdown);
                } catch (IllegalStateException shuttingDown) {
                    // The JVM is already running shutdown hooks.
                }
            }
        }
    }

    private static Registry registry(CatalogMigration flow) {
        return new Registry(List.<Flow<?>>of(flow));
    }

    private static BlobCache openCache(Path path) throws Exception {
        Files.createDirectories(path);
        return BlobCache.open(new BlobCacheConfig(path.toString(), 32L << 20));
    }

    private static boolean validCommand(String[] args) {
        return args.length > 0 && switch (args[0]) {
            case "worker" -> args.length == 1;
            case "start" -> args.length == 3;
            case "status" -> args.length == 2;
            case "wait" -> args.length == 2 || args.length == 3;
            default -> false;
        };
    }

    private static Duration waitDuration(String[] args) {
        long seconds = args.length == 3 ? Long.parseLong(args[2]) : 30;
        if (seconds <= 0) {
            throw new IllegalArgumentException("Wait duration must be positive");
        }
        return Duration.ofSeconds(seconds);
    }
}
