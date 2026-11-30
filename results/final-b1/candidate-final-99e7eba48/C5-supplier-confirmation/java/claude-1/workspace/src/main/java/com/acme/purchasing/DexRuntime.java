package com.acme.purchasing;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** One Worker, one Client and one BlobCache for this process. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final CompletableFuture<Void> workerResult;

    private DexRuntime(BlobCache blobCache, Worker worker, Client client, Thread workerThread,
            CompletableFuture<Void> workerResult) {
        this.blobCache = blobCache;
        this.worker = worker;
        this.client = client;
        this.workerThread = workerThread;
        this.workerResult = workerResult;
    }

    public Client client() {
        return client;
    }

    public boolean isReady() {
        return !workerResult.isDone() && worker.getPullRegistrationState().isReady();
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
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable failure) {
                workerResult.completeExceptionally(failure);
            }
        }, "dex-worker");
        workerThread.start();
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, workerThread, workerResult);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            runtime.close();
            throw interrupted;
        } catch (TimeoutException | RuntimeException failure) {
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
