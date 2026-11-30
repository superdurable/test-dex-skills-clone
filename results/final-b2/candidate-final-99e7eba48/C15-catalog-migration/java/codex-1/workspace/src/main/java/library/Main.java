package library;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

public final class Main {
    public static void main(String[] args) throws Exception {
        if (args.length < 2) { System.err.println("Usage: Main <start|state|worker> <migration-number> [branch] [server-address]"); System.exit(2); }
        String address = args.length > 3 ? args[3] : System.getenv().getOrDefault("DEX_SERVER", "localhost:50051");
        MigrationFlow flow = new MigrationFlow();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            CompletableFuture<Void> result = new CompletableFuture<>();
            Thread thread = new Thread(() -> { try { worker.start(); result.complete(null); } catch (Throwable t) { result.completeExceptionally(t); } }, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                MigrationController controller = new MigrationController(client, flow);
                switch (args[0]) {
                    case "start" -> {
                        if (args.length < 3) throw new IllegalArgumentException("branch required");
                        System.out.println("Flow ID: " + controller.start(args[1], args[2]));
                        System.out.println("Worker running; press Ctrl-C to stop it. Use state in another process.");
                        result.get();
                    }
                    case "state" -> System.out.println(controller.state(args[1]));
                    case "worker" -> result.get();
                    default -> throw new IllegalArgumentException("unknown command");
                }
            } finally { worker.close(); thread.join(); }
        }
    }
}
