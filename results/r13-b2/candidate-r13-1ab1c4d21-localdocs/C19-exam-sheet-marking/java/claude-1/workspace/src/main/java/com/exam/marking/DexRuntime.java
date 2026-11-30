package com.exam.marking;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** Registry, BlobCache, Worker and Client of this process. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final CompletableFuture<Void> workerResult;

    private DexRuntime(BlobCache b, Worker w, Client c, Thread t, CompletableFuture<Void> r) {
        blobCache = b; worker = w; client = c; workerThread = t; workerResult = r;
    }

    public Client client() { return client; }

    public CompletableFuture<Void> workerResult() { return workerResult; }

    public static DexRuntime start(String serverAddress, String cacheDirectory, List<Flow<?>> flows)
            throws InterruptedException, TimeoutException {
        Registry registry = new Registry(flows);
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(Integer.parseInt(System.getenv().getOrDefault("WORKER_SLOTS", "250"))).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        CompletableFuture<Void> result = new CompletableFuture<>();
        Thread t = new Thread(() -> {
            try {
                worker.start();
                result.complete(null);
            } catch (Throwable e) {
                result.completeExceptionally(e);
            }
        }, "dex-worker");
        t.start();
        DexRuntime rt = new DexRuntime(blobCache, worker, client, t, result);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException e) {
            rt.close();
            throw e;
        }
        return rt;
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }
}
