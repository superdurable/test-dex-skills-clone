package visa;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

/** Starts a worker and demonstrates the controller against a local server. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = args.length == 0 ? "127.0.0.1:8801" : args[0];
        VisaApplication flow = new VisaApplication();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 28));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                 .pull(PullWorkerOptions.newBuilder().appWorkerID(UUID.randomUUID().toString()).maxConcurrentTasks(16).reservedRpcTasks(4).build()).build())) {
            flow.setClient(client);
            CompletableFuture<Void> result = new CompletableFuture<>();
            Thread thread = new Thread(() -> { try { worker.start(); result.complete(null); } catch (Throwable e) { result.completeExceptionally(e); } }, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                VisaController controller = new VisaController(client, flow);
                String id = controller.start(new VisaApplication.Application("demo-" + UUID.randomUUID(), "Example traveler", new String[]{"passport"}));
                client.waitForAttributeMatch(id, flow.status, AttributeMatch.equalTo("awaiting pickup"), WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(30)).build());
                System.out.println(controller.read(id));
                controller.choosePickup(id, "2030-01-01 10:00");
                client.waitForFlow(id, Duration.ofSeconds(30));
                System.out.println(controller.read(id));
            } finally { worker.close(); thread.join(); }
            result.get();
        }
    }
}
