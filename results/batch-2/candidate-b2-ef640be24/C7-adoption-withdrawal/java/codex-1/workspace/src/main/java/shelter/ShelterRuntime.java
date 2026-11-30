package shelter;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

/** Starts a pull Worker and exposes the controller to an embedding application. */
public final class ShelterRuntime implements AutoCloseable {
    private final BlobCache cache;
    private final Client client;
    private final Worker worker;
    private final Thread thread;
    public final Controller controller;
    public ShelterRuntime(String server, String cacheDirectory) throws Exception {
        AtomicReference<Client> ref = new AtomicReference<>();
        HomeVisitFlow visit = new HomeVisitFlow(ref::get);
        AdoptionFlow adoption = new AdoptionFlow(ref::get, visit);
        Registry registry = new Registry(List.<Flow<?>>of(adoption, visit));
        cache = BlobCache.open(new BlobCacheConfig(cacheDirectory, 1L << 30));
        client = new Client(registry, cache, new ClientOptions(server));
        ref.set(client);
        worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        thread = new Thread(worker::start, "dex-worker");
        thread.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));
        controller = new Controller(client, adoption, visit);
    }
    @Override public void close() throws Exception { worker.close(); thread.join(); client.close(); cache.close(); }
    public static void main(String[] args) throws Exception {
        try (ShelterRuntime runtime = new ShelterRuntime(args.length > 0 ? args[0] : "127.0.0.1:8805", ".dex-cache")) {
            System.out.println("Worker ready");
            Thread.currentThread().join();
        }
    }
}
