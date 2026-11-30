package com.library.migration;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** One Worker, one Client and one BlobCache for the process. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;

    private DexRuntime(BlobCache b, Worker w, Client c, Thread t) {
        blobCache = b; worker = w; client = c; workerThread = t;
    }

    public Client client() { return client; }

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
        Thread t = new Thread(() -> {
            try { worker.start(); result.complete(null); } catch (Throwable e) { result.completeExceptionally(e); }
        }, "dex-worker");
        t.start();
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, t);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException e) {
            runtime.close();
            throw e;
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
