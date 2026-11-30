package org.shelter.adoption;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** Worker, Client and BlobCache for the adoption process, with the visit service injected. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    public final AdoptionController controller;

    private DexRuntime(BlobCache blobCache, Worker worker, Client client, Thread workerThread,
                       AdoptionController controller) {
        this.blobCache = blobCache;
        this.worker = worker;
        this.client = client;
        this.workerThread = workerThread;
        this.controller = controller;
    }

    public static DexRuntime start(String serverAddress, String cacheDirectory, VisitService visitService)
            throws InterruptedException, TimeoutException {
        Client[] clientHolder = new Client[1];
        HomeVisitFlow visitFlow = new HomeVisitFlow(visitService);
        ApplicationFlow applicationFlow = new ApplicationFlow(() -> clientHolder[0], visitFlow);
        Registry registry = new Registry(List.<Flow<?>>of(applicationFlow, visitFlow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        clientHolder[0] = client;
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
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, workerThread,
                new AdoptionController(client, applicationFlow, visitFlow));
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            runtime.close();
            throw failure;
        }
        return runtime;
    }

    @Override
    public void close() {
        try {
            worker.close();
            workerThread.join();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        client.close();
        blobCache.close();
    }
}
