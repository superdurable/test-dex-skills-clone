package transfer;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

/** Run a worker and optionally start/read one example transfer. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = System.getenv().getOrDefault("DEX_FLOW_SERVICE_ADDRESS", "127.0.0.1:8801");
        TransferFlow flow = new TransferFlow(new Warehouse.Fixed());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache-" + ProcessHandle.current().pid(), 1L << 30));
             Client client = new Client(registry, cache, new ClientOptions(address));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address).pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build())) {
            Thread workerThread = new Thread(worker::start, "dex-worker");
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                TransferController controller = new TransferController(client, flow);
                if (args.length > 0) {
                    if (args[0].equals("start") && args.length == 8) {
                        String run = controller.start(args[1], args[2], new TransferFlow.Request(args[3], args[4], args[5], Long.parseLong(args[6]), args[7]));
                        System.out.println("flow=" + args[1] + " run=" + run);
                    } else if (args[0].equals("state") && args.length == 2) {
                        System.out.println(controller.state(args[1]));
                    } else throw new IllegalArgumentException("start ID REQUEST_ID SOURCE DESTINATION PRODUCT QUANTITY NOTE | state ID");
                } else {
                    System.out.println("Worker ready at " + address);
                    workerThread.join();
                }
            } finally { worker.close(); workerThread.join(); }
        }
    }
}
