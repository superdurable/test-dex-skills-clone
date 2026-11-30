package example;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.Scanner;
import java.util.concurrent.CompletableFuture;

/** Local interactive controller. Arguments in the input are separated by |. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = args.length == 0 ? "127.0.0.1:8803" : args[0];
        PurchaseOrderFlow flow = new PurchaseOrderFlow();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            CompletableFuture<Void> result = new CompletableFuture<>();
            Thread thread = new Thread(() -> {
                try { worker.start(); result.complete(null); }
                catch (Throwable t) { result.completeExceptionally(t); }
            }, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                if (result.isDone()) result.join();
                PurchaseOrderController controller = new PurchaseOrderController(client, flow);
                System.out.println("Commands: start|id|supplier|goods, confirm|id|note, decline|id|note, cancel|id, state|id, quit");
                Scanner scanner = new Scanner(System.in);
                while (scanner.hasNextLine()) {
                    String[] parts = scanner.nextLine().split("\\|", -1);
                    try {
                        if (result.isDone()) { result.join(); throw new IllegalStateException("Worker stopped"); }
                        switch (parts[0]) {
                            case "start" -> { require(parts, 4); System.out.println("run " + controller.start(parts[1], parts[2], parts[3])); }
                            case "confirm" -> { require(parts, 3); controller.confirm(parts[1], parts[2]); System.out.println("submitted"); }
                            case "decline" -> { require(parts, 3); controller.decline(parts[1], parts[2]); System.out.println("submitted"); }
                            case "cancel" -> { require(parts, 2); controller.cancel(parts[1]); System.out.println("submitted"); }
                            case "state" -> { require(parts, 2); System.out.println(controller.state(parts[1]).map(Object::toString).orElse("waiting for decision")); }
                            case "quit" -> { return; }
                            default -> System.out.println("Unknown command");
                        }
                    } catch (RuntimeException e) { System.err.println(e.getClass().getSimpleName() + ": " + e.getMessage()); }
                }
            } finally { worker.close(); thread.join(); }
        }
    }
    private static void require(String[] parts, int n) {
        if (parts.length != n) throw new IllegalArgumentException("Wrong number of fields");
    }
}
