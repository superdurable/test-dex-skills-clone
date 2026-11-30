package warehouse;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** CLI: start ID REQUEST_ID SOURCE DEST PRODUCT QUANTITY [NOTE], or read ID. */
public final class Main {
    public static void main(String[] args) throws Exception {
        if (args.length == 0) throw new IllegalArgumentException("Use start or read");
        String address = System.getenv().getOrDefault("DEX_ADDRESS", "localhost:8080");
        TransferFlow flow = new TransferFlow(new Warehouse());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 28));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            Thread thread = new Thread(worker::start, "dex-worker");
            thread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                TransferController controller = new TransferController(client, flow);
                if (args[0].equals("start") && (args.length == 7 || args.length == 8)) {
                    System.out.println(controller.start(args[1], args[2], new TransferRequest(args[3], args[4], args[5], Long.parseLong(args[6]), args.length == 8 ? args[7] : null)));
                    System.out.println("Worker running; press Ctrl-C to stop.");
                    thread.join();
                } else if (args[0].equals("read") && args.length == 2) {
                    System.out.println(controller.read(args[1]));
                } else throw new IllegalArgumentException("Invalid command");
            } finally { worker.close(); thread.join(); }
        }
    }
}
