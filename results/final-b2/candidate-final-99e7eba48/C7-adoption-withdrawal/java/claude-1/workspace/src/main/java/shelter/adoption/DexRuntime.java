package shelter.adoption;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeoutException;

/** One Registry, BlobCache, Worker and Client for both Flows. */
public final class DexRuntime implements AutoCloseable {
    public final HomeVisitFlow homeVisitFlow;
    public final AdoptionApplicationFlow applicationFlow;
    public final Client client;
    private final BlobCache blobCache;
    private final Worker worker;
    private final Thread workerThread;
    private final CompletableFuture<Void> workerResult;

    private DexRuntime(HomeVisitFlow v, AdoptionApplicationFlow a, Client c, BlobCache b, Worker w,
                       Thread t, CompletableFuture<Void> r) {
        homeVisitFlow = v; applicationFlow = a; client = c; blobCache = b; worker = w; workerThread = t;
        workerResult = r;
    }

    public static DexRuntime start(String serverAddress, String cacheDirectory, VisitService visitService)
            throws InterruptedException, TimeoutException {
        Client[] holder = new Client[1]; // the Flows need the Client, the Client needs the Registry
        HomeVisitFlow visit = new HomeVisitFlow(visitService, () -> holder[0]);
        AdoptionApplicationFlow application = new AdoptionApplicationFlow(() -> holder[0], () -> visit);
        Registry registry = new Registry(List.<Flow<?>>of(visit, application));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(serverAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(serverAddress));
        holder[0] = client;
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
        DexRuntime runtime = new DexRuntime(visit, application, client, blobCache, worker, thread, result);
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
