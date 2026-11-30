package com.acme.transfers;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeoutException;

/** One Worker, one Client, one shared BlobCache. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private volatile Throwable workerFailure;

    private DexRuntime(BlobCache blobCache, Worker worker, Client client, Thread workerThread) {
        this.blobCache = blobCache;
        this.worker = worker;
        this.client = client;
        this.workerThread = workerThread;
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
        DexRuntime[] holder = new DexRuntime[1];
        Thread thread = new Thread(() -> {
            try {
                worker.start();
            } catch (Throwable failure) {
                holder[0].workerFailure = failure;
            }
        }, "dex-worker");
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, thread);
        holder[0] = runtime;
        thread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            if (failure instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            runtime.close();
            throw failure;
        }
        return runtime;
    }

    public Client client() {
        return client;
    }

    public Throwable workerFailure() {
        return workerFailure;
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }
}
