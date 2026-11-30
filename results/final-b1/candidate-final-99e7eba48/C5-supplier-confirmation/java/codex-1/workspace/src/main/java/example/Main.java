package example;

import io.superdurable.dex.*;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/** Minimal line-oriented controller: start ID REQUEST_ID; confirm/decline/cancel ID NOTE; read ID. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = args.length > 0 ? args[0] : "127.0.0.1:8801";
        PurchaseOrderFlow flow = new PurchaseOrderFlow();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(".tmp/blob-cache", 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(address));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread thread = new Thread(() -> { try { worker.start(); workerResult.complete(null); }
            catch (Throwable t) { workerResult.completeExceptionally(t); } }, "dex-worker");
        thread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
            PurchaseOrderController controller = new PurchaseOrderController(client, flow);
            System.out.println("Ready: start ID REQUEST_ID | confirm ID NOTE | decline ID NOTE | cancel ID REASON | read ID | quit");
            BufferedReader input = new BufferedReader(new InputStreamReader(System.in));
            String line;
            while ((line = input.readLine()) != null) {
                if (workerResult.isDone()) { workerResult.join(); throw new IllegalStateException("Worker stopped"); }
                String[] parts = line.trim().split("\\s+", 3);
                try {
                    if (parts[0].equals("quit")) break;
                    if (parts.length < 2) throw new IllegalArgumentException("Order ID required");
                    switch (parts[0]) {
                        case "start" -> { requireThird(parts); System.out.println("run=" + controller.start(parts[1], parts[2])); }
                        case "confirm" -> { requireThird(parts); controller.confirm(parts[1], parts[2]); System.out.println("submitted"); }
                        case "decline" -> { requireThird(parts); controller.decline(parts[1], parts[2]); System.out.println("submitted"); }
                        case "cancel" -> { requireThird(parts); controller.cancel(parts[1], parts[2]); System.out.println("submitted"); }
                        case "read" -> System.out.println(controller.read(parts[1]));
                        default -> System.out.println("Unknown command");
                    }
                } catch (Exception e) { System.out.println("Error: " + e.getClass().getSimpleName() + ": " + e.getMessage()); }
            }
        } finally { worker.close(); thread.join(); client.close(); cache.close(); }
    }
    private static void requireThird(String[] parts) { if (parts.length < 3) throw new IllegalArgumentException("Missing request ID or note"); }
}
