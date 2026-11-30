package com.acme.purchasing;

import io.superdurable.dex.Flow;
import java.nio.file.Files;
import java.util.List;

/** Starts the Worker, Client and HTTP controller. Env: DEX_SERVER_ADDRESS, PORT. */
public final class Main {
    public static void main(String[] args) throws Exception {
        // Fixed-result stand-in for the real fulfilment service.
        FulfilmentService fulfilment = (poNumber, supplierId, key) ->
                new FulfilmentService.FulfilmentHandoff("ACCEPTED", "FUL-0001");
        PurchaseOrderFlow flow = new PurchaseOrderFlow(fulfilment);
        DexRuntime dex = DexRuntime.start(
                System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
                Files.createTempDirectory("po-blob-cache").toString(),
                List.<Flow<?>>of(flow));
        var server = new PurchaseOrderController(dex.client(), flow)
                .listen(Integer.parseInt(System.getenv().getOrDefault("PORT", "8080")));
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                dex.close();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }));
    }
}
