package library.migration;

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

import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;

public final class Main {
    public static void main(String[] args) {
        try {
            int exit = run(args);
            if (exit != 0) {
                System.exit(exit);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            fail("Interrupted");
        } catch (Exception failure) {
            fail(failure.getMessage());
        }
    }

    private static int run(String[] args) throws Exception {
        String command = args.length == 0 ? "" : args[0];
        int expected = switch (command) {
            case "worker" -> 1;
            case "start" -> 3;
            case "status", "wait" -> 2;
            default -> 0;
        };
        if (expected == 0 || args.length != expected) {
            throw new IllegalArgumentException("Usage: worker | start MIGRATION_NUMBER BRANCH_ID | status MIGRATION_NUMBER | wait MIGRATION_NUMBER");
        }
        String server = requireEnv("DEX_SERVER_ADDRESS");
        boolean workerCommand = command.equals("worker");
        Path runtime = Path.of(envOrDefault("DEX_RUNTIME_DIR", ".dex-runtime"));
        CatalogMigration flow;
        if (workerCommand) {
            var services = new CatalogServices(requireEnv("DEX_TEST_SERVICES_URL"));
            flow = new CatalogMigration(services, new PageSpool(runtime.resolve("spool")));
        } else {
            // A controller uses the schema and the SDK Client without executing Steps.
            flow = new CatalogMigration(null, null);
        }

        Registry registry = new Registry(List.<Flow<?>>of(flow));
        Path cacheDir = runtime.resolve(workerCommand ? "worker-cache" : "client-cache");
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir.toString(), 64L * 1024 * 1024))) {
            if (workerCommand) {
                serve(registry, cache, server);
                return 0;
            }
            try (Client client = new Client(registry, cache, new ClientOptions(server))) {
                var controller = new MigrationController(client, flow);
                return switch (command) {
                    case "start" -> print(controller.start(args[1], args[2]));
                    case "status" -> print(controller.status(args[1]));
                    case "wait" -> {
                        var outcome = controller.waitForCompletion(args[1]);
                        print(outcome);
                        yield outcome.status() == FlowStatus.COMPLETED ? 0 : 1;
                    }
                    default -> throw new IllegalStateException("Unexpected command " + command);
                };
            }
        }
    }

    private static void serve(Registry registry, BlobCache cache, String server) throws Exception {
        var options = WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder()
                        .maxConcurrentTasks(16)
                        .stopDrainTimeout(Duration.ofSeconds(90))
                        .build())
                .build();
        Worker worker = new Worker(registry, cache, options);
        var completion = new FutureTask<Void>(() -> {
            worker.start();
            return null;
        });
        Thread runner = new Thread(completion, "dex-worker");
        Thread shutdown = new Thread(() -> {
            worker.close();
            try {
                runner.join();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }, "dex-worker-shutdown");

        Runtime.getRuntime().addShutdownHook(shutdown);
        runner.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(20));
            System.out.println("Worker ready at " + server);
            completion.get();
        } catch (ExecutionException failure) {
            throw new IllegalStateException("Dex Worker failed: " + failure.getCause(), failure.getCause());
        } finally {
            try {
                if (Runtime.getRuntime().removeShutdownHook(shutdown)) {
                    shutdown.run();
                }
            } catch (IllegalStateException shuttingDown) {
                // The JVM is running the hook.
            }
        }
    }

    private static int print(Object value) throws Exception {
        System.out.println(CatalogServices.JSON.writeValueAsString(value));
        return 0;
    }

    private static String requireEnv(String name) {
        String value = System.getenv(name);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(name + " is required");
        }
        return value;
    }

    private static String envOrDefault(String name, String fallback) {
        String value = System.getenv(name);
        return value == null || value.isBlank() ? fallback : value;
    }

    private static void fail(String message) {
        System.err.println(message);
        System.exit(1);
    }
}
