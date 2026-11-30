package library.migration;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** Wires Worker and Client, starts one migration, prints progress and the final report. */
public class Main {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "localhost:7233";
        CatalogMigrationFlow flow = new CatalogMigrationFlow(FixedCatalogs.oldCatalog(), FixedCatalogs.newCatalog());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig("build/blob-cache", 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(8).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(server));
        Thread t = new Thread(() -> {
            try { worker.start(); } catch (Exception e) { e.printStackTrace(); }
        });
        t.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        MigrationController controller = new MigrationController(client, flow);
        controller.startMigration(1L, "main-branch");
        System.out.println("progress: " + controller.getProgress(1L));
        System.out.println("report: " + controller.waitForReport(1L, Duration.ofMinutes(2)));

        worker.close();
        t.join();
        client.close();
        cache.close();
    }
}
