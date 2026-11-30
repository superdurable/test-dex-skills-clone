package com.acme.procurement;

import static org.junit.jupiter.api.Assertions.*;

import com.acme.procurement.PurchaseOrderController.PurchaseOrderState;
import com.acme.procurement.PurchaseOrderFlow.PurchaseOrderRequest;
import io.superdurable.dex.*;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.*;

/** Runs against a real Dex Server: start one with `dexcli dev`. */
class PurchaseOrderFlowIntegTest {
    private static PurchaseOrderFlow flow;
    private static DexRuntime dex;
    private static PurchaseOrderController controller;

    @BeforeAll
    static void start() throws Exception {
        flow = new PurchaseOrderFlow((key, order, note) -> "FULFILMENT-" + order.purchaseOrderId());
        dex = DexRuntime.start(System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
                Files.createTempDirectory("dex-cache").toString(), List.<Flow<?>>of(flow));
        controller = new PurchaseOrderController(dex.client(), flow);
    }

    @AfterAll
    static void stop() throws Exception {
        dex.close();
    }

    private static String place() {
        String id = "PO-" + UUID.randomUUID();
        controller.placePurchaseOrder(new PurchaseOrderRequest(id, "SUP-1", "BUYER-1", "widgets"));
        return id;
    }

    private static FlowResult finish(String id) {
        FlowResult r = dex.client().waitForFlow(PurchaseOrderController.flowId(id), Duration.ofSeconds(30));
        assertEquals(FlowStatus.COMPLETED, r.getStatus());
        return r;
    }

    @Test
    void confirmationIsHandedToFulfilment() {
        String id = place();
        controller.confirm(id, "ok");
        finish(id);
        PurchaseOrderState s = controller.getState(id);
        assertEquals("CONFIRMED", s.status());
        assertEquals("HANDED_OFF", s.fulfilmentStatus());
        assertEquals("FULFILMENT-" + id, s.fulfilmentReference());
    }

    @Test
    void declineClosesAndLaterConfirmationChangesNothing() {
        String id = place();
        controller.decline(id, "no stock");
        finish(id);
        assertEquals("DECLINED", controller.getState(id).status());
        assertEquals("DECLINED", controller.confirm(id, "too late"));
        assertEquals("DECLINED", controller.getState(id).status());
    }

    @Test
    void buyerCancelsWhileWaiting() {
        String id = place();
        controller.cancel(id, "found elsewhere");
        finish(id);
        PurchaseOrderState s = controller.getState(id);
        assertEquals("CANCELLED", s.status());
        assertEquals("found elsewhere", s.note());
    }

    @Test
    void deadlineCancelsAndLateAnswerIsIgnored() {
        String id = place();
        String flowId = PurchaseOrderController.flowId(id);
        dex.client().waitForAttributeMatch(flowId, flow.orderStatus,
                AttributeMatch.equalTo(PurchaseOrderFlow.AWAITING_ANSWER),
                WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(20)).build());
        dex.client().skipTimer(flowId, StepExecutionId.of("AwaitSupplierAnswer"),
                TimerId.byConditionId("supplier-answer-deadline"));
        finish(id);
        assertEquals("CANCELLED", controller.getState(id).status());
        assertEquals("CANCELLED", controller.confirm(id, "late"));
    }
}
