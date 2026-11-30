package hotel;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/** Starts one pull worker and exposes the controller to its host. */
public final class RoomRuntime implements AutoCloseable {
    private final BlobCache cache;
    private final Worker worker;
    private final Client client;
    private final Thread workerThread;
    public final RoomController controller;
    public final CompletableFuture<Void> workerResult = new CompletableFuture<>();
    public RoomRuntime(String address, String cachePath) throws Exception {
        RoomFlow flow = new RoomFlow();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        cache = BlobCache.open(new BlobCacheConfig(cachePath, 1L << 30));
        client = new Client(registry, cache, new ClientOptions(address));
        worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        controller = new RoomController(client, flow);
        workerThread = new Thread(() -> { try { worker.start(); workerResult.complete(null); }
            catch (Throwable failure) { workerResult.completeExceptionally(failure); } }, "room-worker");
        workerThread.start();
        try { worker.waitPullRegistered(Duration.ofSeconds(30)); }
        catch (Exception e) { close(); throw e; }
    }
    @Override public void close() throws InterruptedException {
        worker.close(); workerThread.join(); client.close(); cache.close();
    }
    public static void main(String[] args) throws Exception {
        String address = args.length > 0 ? args[0] : "127.0.0.1:8801";
        try (RoomRuntime runtime = new RoomRuntime(address, "/tmp/room-blob-cache")) {
            System.out.println("Room worker ready at " + address);
            runtime.workerResult.get();
        }
    }
}
