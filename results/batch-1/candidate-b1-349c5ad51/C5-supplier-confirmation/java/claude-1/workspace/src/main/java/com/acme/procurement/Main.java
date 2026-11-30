package com.acme.procurement;

import com.acme.procurement.PurchaseOrderFlow.PurchaseOrderRequest;
import io.superdurable.dex.Flow;
import java.nio.file.Files;
import java.util.List;

/** Minimal wiring with the fulfilment service replaced by a fixed result. */
public final class Main {
    public static void main(String[] args) throws Exception {
        PurchaseOrderFlow flow = new PurchaseOrderFlow(
                (key, order, note) -> "FULFILMENT-" + order.purchaseOrderId());
        String address = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        try (DexRuntime dex = DexRuntime.start(address, Files.createTempDirectory("dex-cache").toString(),
                List.<Flow<?>>of(flow))) {
            PurchaseOrderController controller = new PurchaseOrderController(dex.client(), flow);
            controller.placePurchaseOrder(new PurchaseOrderRequest("PO-1", "SUP-1", "BUYER-1", "100 widgets"));
            System.out.println(controller.getState("PO-1"));
            System.out.println(controller.confirm("PO-1", "Will ship Monday"));
            Thread.sleep(2000);
            System.out.println(controller.getState("PO-1"));
        }
    }
}
