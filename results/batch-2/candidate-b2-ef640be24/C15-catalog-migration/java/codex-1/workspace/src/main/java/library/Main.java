package library;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

public final class Main {
    public static void main(String[] args) throws Exception {
        String address = System.getenv().getOrDefault("DEX_ADDRESS", "127.0.0.1:8803");
        CatalogMigration flow = new CatalogMigration(
            (branch, page) -> switch (page) {
                case 0 -> new CatalogMigration.Page(new CatalogMigration.Record[]{new CatalogMigration.Record("1", "First"), new CatalogMigration.Record("2", "Second")}, false);
                case 1 -> new CatalogMigration.Page(new CatalogMigration.Record[]{new CatalogMigration.Record("3", "Third")}, true);
                default -> throw new IllegalArgumentException("Unexpected page");
            },
            (branch, record) -> { /* Fixed successful response. Real adapter must use record.number() as its idempotency reference. */ });
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            CompletableFuture<Void> result = new CompletableFuture<>();
            Thread thread = new Thread(() -> { try { worker.start(); result.complete(null); } catch (Throwable e) { result.completeExceptionally(e); } }, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                MigrationController controller = new MigrationController(client, flow);
                if (args.length == 2 && args[0].equals("state")) {
                    System.out.println(controller.state(args[1]));
                } else if (args.length == 3 && args[0].equals("start")) {
                    String id = controller.start(args[1], args[2]);
                    System.out.println("Started " + id);
                    FlowResult finished = client.waitForFlow(id, Duration.ofMinutes(2));
                    System.out.println("Flow status: " + finished.getStatus());
                    System.out.println(controller.state(args[1]));
                    if (finished.getStatus() != FlowStatus.COMPLETED) throw new IllegalStateException(finished.getErrorMessage());
                    System.out.println("Result: " + finished.getSingleOutput(CatalogMigration.Result.class));
                } else {
                    System.out.println("Usage: start MIGRATION_NUMBER BRANCH | state MIGRATION_NUMBER");
                }
                if (result.isCompletedExceptionally()) result.join();
            } finally { worker.close(); thread.join(); }
        }
    }
}
