package com.hotel.rooms;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** Worker, Client and blob cache in one process. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    final CompletableFuture<Void> workerResult;

    private DexRuntime(BlobCache b, Worker w, Client c, Thread t, CompletableFuture<Void> r) {
        blobCache = b;
        worker = w;
        client = c;
        workerThread = t;
        workerResult = r;
    }

    public Client client() {
        return client;
    }

    public static DexRuntime start(String serverAddress, String cacheDirectory, List<Flow<?>> flows)
            throws InterruptedException, TimeoutException {
        Registry registry = new Registry(flows);
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        CompletableFuture<Void> result = new CompletableFuture<>();
        Thread thread = new Thread(() -> {
            try {
                worker.start();
                result.complete(null);
            } catch (Throwable failure) {
                result.completeExceptionally(failure);
            }
        }, "dex-worker");
        thread.start();
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, thread, result);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            runtime.close();
            throw failure;
        }
        return runtime;
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }
}
