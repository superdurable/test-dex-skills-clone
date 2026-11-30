package com.acme.transfers;

import io.superdurable.dex.Flow;

import java.nio.file.Files;
import java.time.Duration;
import java.util.List;

/** Starts the Worker with stubbed warehouses, runs one transfer, and prints its state. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String server = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        StockTransferFlow flow = new StockTransferFlow(new StubWarehouseService());
        String cache = Files.createTempDirectory("transfers-blobs").toString();
        try (DexRuntime runtime = DexRuntime.start(server, cache, List.<Flow<?>>of(flow))) {
            TransferController controller = new TransferController(runtime.client(), flow);
            String transferId = args.length > 0 ? args[0] : "demo-1";
            String flowId = controller.startTransfer(new StockTransferFlow.TransferRequest(
                    transferId, "sku-42", "wh-east", "wh-west", 10, "rebalancing"));
            System.out.println("started " + flowId + " -> " + controller.getTransferState(transferId));
            runtime.client().waitForFlow(flowId, Duration.ofSeconds(30));
            System.out.println("final " + controller.getTransferState(transferId));
        }
    }
}
