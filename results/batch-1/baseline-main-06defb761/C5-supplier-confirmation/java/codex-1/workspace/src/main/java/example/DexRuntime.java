package example;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/** Shared worker/client lifecycle. */
public final class DexRuntime implements AutoCloseable {
    public final PurchaseOrder flow = new PurchaseOrder();
    public final Client client;
    public final PurchaseOrderController controller;
    private final BlobCache cache;
    private final Worker worker;
    private final Thread thread;
    public final CompletableFuture<Void> workerResult = new CompletableFuture<>();

    public DexRuntime(String address, String cacheDirectory) throws Exception {
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        cache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address).build());
        client = new Client(registry, cache, new ClientOptions(address));
        controller = new PurchaseOrderController(client, flow);
        thread = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); }
            catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        thread.start();
        try { worker.waitPullRegistered(Duration.ofSeconds(30)); }
        catch (Exception e) { close(); throw e; }
    }
    public void close() throws InterruptedException {
        worker.close(); thread.join(); client.close(); cache.close();
    }
}
