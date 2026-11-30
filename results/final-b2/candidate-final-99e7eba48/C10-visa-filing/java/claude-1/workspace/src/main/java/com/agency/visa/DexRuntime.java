package com.agency.visa;

import io.superdurable.dex.*;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** One Worker and one Client in this process. */
public final class DexRuntime implements AutoCloseable {
    public final VisaApplicationFlow flow;
    public final Client client;
    private final BlobCache blobCache;
    private final Worker worker;
    private final Thread workerThread;

    private DexRuntime(VisaApplicationFlow flow, Client client, BlobCache blobCache, Worker worker, Thread workerThread) {
        this.flow = flow;
        this.client = client;
        this.blobCache = blobCache;
        this.worker = worker;
        this.workerThread = workerThread;
    }

    public static DexRuntime start(String serverAddress, String cacheDirectory,
                                   ConsulatePortal portal, Notifier notifier)
            throws Exception {
        Files.createDirectories(java.nio.file.Path.of(cacheDirectory));
        VisaApplicationFlow flow = new VisaApplicationFlow(portal, notifier);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        CompletableFuture<Void> result = new CompletableFuture<>();
        Thread t = new Thread(() -> {
            try {
                worker.start();
                result.complete(null);
            } catch (Throwable failure) {
                result.completeExceptionally(failure);
            }
        }, "dex-worker");
        t.start();
        DexRuntime runtime = new DexRuntime(flow, client, blobCache, worker, t);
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
