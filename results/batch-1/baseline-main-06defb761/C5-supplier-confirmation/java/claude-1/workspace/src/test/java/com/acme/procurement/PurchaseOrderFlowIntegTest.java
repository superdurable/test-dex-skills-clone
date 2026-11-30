package com.acme.procurement;

import static org.junit.jupiter.api.Assertions.*;

import io.superdurable.dex.Flow;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.*;

/** Needs a local Dex Server: `dexcli dev` (address from DEX_SERVER_ADDRESS, default 127.0.0.1:8801). */
class PurchaseOrderFlowIntegTest {
    // One Worker per Flow type: a short window for every test keeps the expiry test fast.
    private static final Duration ANSWER_WINDOW = Duration.ofSeconds(10);
    private static PurchaseOrderFlow flow;
    private static DexRuntime dex;
    private static PurchaseOrderController controller;

    @BeforeAll
    static void start() throws Exception {
        flow = new PurchaseOrderFlow(FulfilmentService.FIXED, ANSWER_WINDOW);
        dex = DexRuntime.start(System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
                Files.createTempDirectory("dex-cache").toString(), List.<Flow<?>>of(flow));
        controller = new PurchaseOrderController(dex.client(), flow);
    }

    @AfterAll
    static void stop() throws InterruptedException {
        dex.close();
    }

    private static PurchaseOrderRequest newOrder() {
        return new PurchaseOrderRequest("po-" + UUID.randomUUID(), "supplier-1", "bolts", 100);
    }

    @Test
    void confirmationHandsOffToFulfilment() {
        PurchaseOrderRequest po = newOrder();
        controller.placePurchaseOrder(po);
        assertEquals(PurchaseOrderController.State.AWAITING_ANSWER, controller.getState(po.purchaseOrderId()));
        assertTrue(controller.confirm(po.purchaseOrderId(), "ok").accepted());
        var outcome = controller.awaitOutcome(po.purchaseOrderId(), Duration.ofSeconds(30)).orElseThrow();
        assertEquals(PurchaseOrderOutcome.Status.CONFIRMED, outcome.status());
        assertEquals("FULFILMENT-REF-1", controller.getFulfilmentReference(po.purchaseOrderId()).orElseThrow());
        // late answers change nothing
        assertFalse(controller.decline(po.purchaseOrderId(), "too late").accepted());
        assertFalse(controller.cancel(po.purchaseOrderId(), "too late").accepted());
        assertEquals(PurchaseOrderController.State.CONFIRMED, controller.getState(po.purchaseOrderId()));
    }

    @Test
    void declineClosesOrder() {
        PurchaseOrderRequest po = newOrder();
        controller.placePurchaseOrder(po);
        controller.decline(po.purchaseOrderId(), "no stock");
        var outcome = controller.awaitOutcome(po.purchaseOrderId(), Duration.ofSeconds(30)).orElseThrow();
        assertEquals(PurchaseOrderOutcome.Status.DECLINED, outcome.status());
        assertEquals("no stock", outcome.note());
        assertFalse(controller.confirm(po.purchaseOrderId(), "late").accepted());
        assertEquals(PurchaseOrderController.State.DECLINED, controller.getState(po.purchaseOrderId()));
    }

    @Test
    void buyerCancelsPendingOrder() {
        PurchaseOrderRequest po = newOrder();
        controller.placePurchaseOrder(po);
        controller.cancel(po.purchaseOrderId(), "sourced elsewhere");
        var outcome = controller.awaitOutcome(po.purchaseOrderId(), Duration.ofSeconds(30)).orElseThrow();
        assertEquals(PurchaseOrderOutcome.Status.CANCELLED, outcome.status());
    }

    @Test
    void unansweredOrderIsCancelledWhenWindowExpires() {
        PurchaseOrderRequest po = newOrder();
        controller.placePurchaseOrder(po);
        var outcome = controller.awaitOutcome(po.purchaseOrderId(), Duration.ofSeconds(40)).orElseThrow();
        assertEquals(PurchaseOrderOutcome.Status.CANCELLED, outcome.status());
        assertFalse(controller.confirm(po.purchaseOrderId(), "late").accepted());
        assertEquals(PurchaseOrderController.State.CANCELLED, controller.getState(po.purchaseOrderId()));
    }
}
