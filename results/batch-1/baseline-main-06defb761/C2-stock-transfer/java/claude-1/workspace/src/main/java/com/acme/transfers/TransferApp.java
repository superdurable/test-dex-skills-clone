package com.acme.transfers;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import io.superdurable.dex.Flow;

/** Minimal demo: start two transfers against a running Dex Server and print their status. */
public final class TransferApp {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "localhost:7233";
        Path cache = Files.createTempDirectory("transfer-blobs");
        TransferFlow flow = new TransferFlow(new FixedWarehouseSystem());
        try (DexRuntime runtime = DexRuntime.start(server, cache.toString(), List.<Flow<?>>of(flow))) {
            TransferController controller = new TransferController(runtime.client(), flow);
            controller.startTransfer(new TransferRequest("t-ok", "widget", "wh-a", "wh-b", 10, "restock"));
            controller.startTransfer(new TransferRequest("t-big", "widget", "wh-a", "wh-b", 500, null));
            for (String id : List.of("t-ok", "t-big")) {
                System.out.println(controller.getTransferStatus(id));
            }
        }
    }
}
