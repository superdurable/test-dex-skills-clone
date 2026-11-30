package com.warehouse.transfer;

import com.warehouse.transfer.TransferFlow.TransferRequest;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;

import java.time.Duration;
import java.util.List;
import java.util.concurrent.TimeUnit;

/** Worker plus demo: starts one transfer against a local Dex Server and prints its state. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "127.0.0.1:8805";
        TransferFlow flow = new TransferFlow(new FixedWarehouseSystem());
        Registry registry = new Registry(List.<io.superdurable.dex.Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(
                java.nio.file.Files.createTempDirectory("transfer-cache").toString(), 1L << 28));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(server)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build());
        Client client = new Client(registry, cache, new ClientOptions(server));
        Thread t = new Thread(() -> {
            try { worker.start(); } catch (Throwable e) { e.printStackTrace(); System.exit(1); }
        }, "dex-worker");
        t.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        TransferController controller = new TransferController(client, flow);
        String suffix = Long.toString(ProcessHandle.current().pid());
        for (int qty : new int[] {10, 500}) {
            String id = "demo-" + suffix + "-" + qty;
            controller.startTransfer(new TransferRequest(id, "sku-1", qty, "WH-A", "WH-B", "demo"));
            try { client.waitForFlow(TransferController.flowIdFor(id), Duration.ofSeconds(30)); } catch (Exception e) { }
            System.out.println(controller.getTransferState(id));
        }
        worker.close();
        t.join();
        client.close();
        cache.close();
        System.exit(0);
    }
}
