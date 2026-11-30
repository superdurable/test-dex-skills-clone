package org.examboard.marking;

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
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;

/** Worker and Client of this application, sharing one Registry and one BlobCache. */
public final class DexRuntime implements AutoCloseable {
    private final BlobCache blobCache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    private final CompletableFuture<Void> workerResult;
    private final SheetGradingFlow gradingFlow;
    private final MarkingSessionFlow sessionFlow;

    private DexRuntime(BlobCache blobCache, Worker worker, Client client, Thread workerThread,
            CompletableFuture<Void> workerResult, SheetGradingFlow gradingFlow, MarkingSessionFlow sessionFlow) {
        this.blobCache = blobCache;
        this.worker = worker;
        this.client = client;
        this.workerThread = workerThread;
        this.workerResult = workerResult;
        this.gradingFlow = gradingFlow;
        this.sessionFlow = sessionFlow;
    }

    public static DexRuntime start(String serverAddress, String cacheDirectory, ScoringService scoring)
            throws InterruptedException, TimeoutException {
        // The Flows need the Client, which needs the Registry built from the Flows.
        AtomicReference<Client> clientRef = new AtomicReference<>();
        SheetGradingFlow gradingFlow = new SheetGradingFlow(scoring, clientRef::get);
        MarkingSessionFlow sessionFlow = new MarkingSessionFlow(gradingFlow, clientRef::get);
        Registry registry = new Registry(List.<Flow<?>>of(sessionFlow, gradingFlow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        clientRef.set(client);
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
        DexRuntime runtime = new DexRuntime(blobCache, worker, client, workerThread, workerResult, gradingFlow, sessionFlow);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (InterruptedException | TimeoutException | RuntimeException failure) {
            runtime.close();
            throw failure;
        }
        return runtime;
    }

    public Client client() {
        return client;
    }

    public MarkingSessionFlow sessionFlow() {
        return sessionFlow;
    }

    public SheetGradingFlow gradingFlow() {
        return gradingFlow;
    }

    public boolean workerFailed() {
        return workerResult.isCompletedExceptionally();
    }

    @Override
    public void close() throws InterruptedException {
        worker.close();
        workerThread.join();
        client.close();
        blobCache.close();
    }
}
