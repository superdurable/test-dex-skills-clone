package warehouse;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** Hosts one worker and controller. Call close when the application stops. */
public final class TransferRuntime implements AutoCloseable {
    private final BlobCache cache;
    private final Worker worker;
    private final Client client;
    private final Thread thread;
    private final CompletableFuture<Void> workerResult;
    public final TransferController controller;

    private TransferRuntime(BlobCache cache, Worker worker, Client client, Thread thread,
                            CompletableFuture<Void> workerResult, TransferFlow flow) {
        this.cache = cache; this.worker = worker; this.client = client; this.thread = thread;
        this.workerResult = workerResult; this.controller = new TransferController(client, flow);
    }
    public static TransferRuntime start(String serverAddress, String cacheDirectory)
            throws InterruptedException, TimeoutException {
        TransferFlow flow = new TransferFlow(new Warehouse.Fixed());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(serverAddress));
        CompletableFuture<Void> result = new CompletableFuture<>();
        Thread thread = new Thread(() -> {
            try { worker.start(); result.complete(null); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        }, "transfer-worker");
        thread.start();
        TransferRuntime runtime = new TransferRuntime(cache, worker, client, thread, result, flow);
        try { worker.waitPullRegistered(Duration.ofSeconds(30)); }
        catch (InterruptedException | TimeoutException | RuntimeException failure) {
            try { runtime.close(); } catch (InterruptedException cleanup) {
                Thread.currentThread().interrupt(); failure.addSuppressed(cleanup);
            }
            throw failure;
        }
        return runtime;
    }
    public CompletableFuture<Void> workerResult() { return workerResult; }
    @Override public void close() throws InterruptedException {
        worker.close(); thread.join(); client.close(); cache.close();
    }
}
