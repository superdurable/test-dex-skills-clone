package com.acme.transfers;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.FlowStatus;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/** Needs a local server: {@code dexcli dev} (default 127.0.0.1:8801). */
class TransferFlowIntegTest {

    /** Records distinct applied references; fails the first call of "add" and can short the source. */
    static final class RecordingWarehouse implements WarehouseSystem {
        final List<String> applied = new CopyOnWriteArrayList<>();
        final AtomicInteger addCalls = new AtomicInteger();
        volatile boolean shortAtRemoval;

        private void apply(String ref) {
            if (!applied.contains(ref)) {
                applied.add(ref);
            }
        }

        public int getAvailableUnits(String w, String p) {
            return 100;
        }

        public void writeLedgerNote(String w, String ref, String text) {
            apply(ref);
        }

        public StockResult removeUnits(String w, String p, int q, String ref) {
            if (shortAtRemoval) {
                return StockResult.INSUFFICIENT_STOCK;
            }
            apply(ref);
            return StockResult.APPLIED;
        }

        public void addUnits(String w, String p, int q, String ref) {
            apply(ref); // applied, then the answer is lost on the first call (timeout after apply)
            if (addCalls.incrementAndGet() == 1) {
                throw new IllegalStateException("timeout after applying");
            }
        }

        public void reverseOperation(String original, String reversal) {
            if (applied.remove(original)) {
                applied.add(reversal);
            }
        }
    }

    private static RecordingWarehouse warehouse;
    private static TransferController controller;
    private static DexRuntime dex;

    @BeforeAll
    static void start() throws Exception {
        warehouse = new RecordingWarehouse();
        TransferFlow flow = new TransferFlow(warehouse);
        dex = DexRuntime.start(System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
                Files.createTempDirectory("dex-cache").toString(), List.<Flow<?>>of(flow));
        controller = new TransferController(dex.client(), flow);
    }

    @AfterAll
    static void stop() throws InterruptedException {
        dex.close();
    }

    private static String id() {
        return UUID.randomUUID().toString();
    }

    @Test
    void completesAndRetriesWithoutApplyingTwice() {
        String id = id();
        controller.startTransfer(new TransferRequest(id, "widget", "a", "b", 5, "n"));
        // idempotent re-start of the same request
        controller.startTransfer(new TransferRequest(id, "widget", "a", "b", 5, "n"));
        FlowResult r = dex.client().waitForFlow("transfer-" + id, Duration.ofSeconds(45));
        assertEquals(FlowStatus.COMPLETED, r.getStatus());
        assertEquals("COMPLETED", controller.getTransferStatus(id).orElseThrow().status());
        assertTrue(warehouse.applied.contains(id + ":add-units"));
        assertEquals(1, warehouse.applied.stream().filter(x -> x.equals(id + ":add-units")).count());
    }

    @Test
    void refusesWhenSourceTooSmall() {
        String id = id();
        controller.startTransfer(new TransferRequest(id, "widget", "a", "b", 1000, null));
        dex.client().waitForFlow("transfer-" + id, Duration.ofSeconds(30));
        assertEquals("REFUSED", controller.getTransferStatus(id).orElseThrow().status());
        assertTrue(warehouse.applied.stream().noneMatch(x -> x.startsWith(id)));
    }

    @Test
    void reversesWhenSourceRunsShortAtRemoval() {
        warehouse.shortAtRemoval = true;
        String id = id();
        try {
            controller.startTransfer(new TransferRequest(id, "widget", "a", "b", 5, null));
            dex.client().waitForFlow("transfer-" + id, Duration.ofSeconds(30));
        } finally {
            warehouse.shortAtRemoval = false;
        }
        assertEquals("REFUSED", controller.getTransferStatus(id).orElseThrow().status());
        assertEquals(List.of(id + ":dispatch-note:reverse"),
                warehouse.applied.stream().filter(x -> x.startsWith(id)).toList());
    }

    @Test
    void unknownTransferHasNoStatus() {
        assertTrue(controller.getTransferStatus(id()).isEmpty());
    }
}
