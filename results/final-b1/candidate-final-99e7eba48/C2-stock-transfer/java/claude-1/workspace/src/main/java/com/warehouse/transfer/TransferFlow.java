package com.warehouse.transfer;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeIndex;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;

import java.time.Duration;

/**
 * One stock transfer between two warehouses.
 *
 * Stages: dispatch note (source ledger), remove units (source), arrival note (destination ledger),
 * add units (destination). Each stage retries for 1 hour; if it still fails, every stage that was or
 * may have been applied is reversed (retried for up to 1 day) and the transfer is marked FAILED.
 * Warehouse references derive from the Flow ID, so every call is safe to repeat.
 */
public class TransferFlow implements Flow<TransferFlow.TransferRequest> {
    /** Business input of one stock transfer. {@code note} is optional. */
    public record TransferRequest(
            String transferId,
            String productId,
            int quantity,
            String sourceWarehouse,
            String destinationWarehouse,
            String note) {
    }

    public static final String IN_PROGRESS = "IN_PROGRESS";
    public static final String COMPLETED = "COMPLETED";
    public static final String REFUSED = "REFUSED";
    public static final String FAILED = "FAILED";

    static final Duration STAGE_RETRY_WINDOW = Duration.ofHours(1);
    static final Duration REVERSAL_RETRY_WINDOW = Duration.ofDays(1);
    private static final Duration CALL_TIMEOUT = Duration.ofSeconds(30);
    private static final Duration MAX_BACKOFF = Duration.ofMinutes(1);

    // dex:indexed-attribute attribute-key:transfer-status index-key:keyword1 index-type:keyword value-type:string description:"Transfer status"
    public final Attribute<String> transferStatus = Attribute.define(
            "transfer-status", String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<String> transferDetail = Attribute.define("transfer-detail", String.class);
    /** Number of stages whose completion was committed (0 to 4). The next stage may be applied but unconfirmed. */
    public final Attribute<Integer> stagesDone = Attribute.define("stages-done", Integer.class);
    /** REFUSED when the source turned out short of stock mid-transfer; otherwise reversal ends FAILED. */
    public final Attribute<String> reversalOutcome = Attribute.define("reversal-outcome", String.class);

    private final WarehouseSystem warehouses;
    private final CheckSourceStock checkSourceStock = new CheckSourceStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveUnitsFromSource removeUnitsFromSource = new RemoveUnitsFromSource();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddUnitsToDestination addUnitsToDestination = new AddUnitsToDestination();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final MarkTransferFailed markTransferFailed = new MarkTransferFailed();
    private final MarkReversalIncomplete markReversalIncomplete = new MarkReversalIncomplete();

    public TransferFlow(WarehouseSystem warehouses) {
        this.warehouses = warehouses;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkSourceStock).otherSteps(
                writeDispatchNote, removeUnitsFromSource, writeArrivalNote, addUnitsToDestination,
                reverseTransfer, markTransferFailed, markReversalIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(transferStatus, transferDetail, stagesDone, reversalOutcome);
    }

    // ---- references: stable per Flow and stage, never time based ----

    static String dispatchRef(Context c) { return c.getFlowId() + ":dispatch-note"; }
    static String removeRef(Context c) { return c.getFlowId() + ":remove-units"; }
    static String arrivalRef(Context c) { return c.getFlowId() + ":arrival-note"; }
    static String addRef(Context c) { return c.getFlowId() + ":add-units"; }

    private static StepOptions.Builder retryingFor(Duration window) {
        return StepOptions.newBuilder()
                .executeMethodTimeout(CALL_TIMEOUT)
                .executeRetry(RetryPolicy.newBuilder()
                        .initialInterval(Duration.ofSeconds(1))
                        .maximumInterval(MAX_BACKOFF)
                        .totalDuration(window)
                        .build());
    }

    private static String dispatchText(TransferRequest r) {
        return "Dispatch " + r.quantity() + " x " + r.productId() + " to " + r.destinationWarehouse()
                + " (transfer " + r.transferId() + ")" + noteSuffix(r);
    }

    private static String arrivalText(TransferRequest r) {
        return "Arrival of " + r.quantity() + " x " + r.productId() + " from " + r.sourceWarehouse()
                + " (transfer " + r.transferId() + ")" + noteSuffix(r);
    }

    private static String noteSuffix(TransferRequest r) {
        return r.note() == null || r.note().isBlank() ? "" : ": " + r.note();
    }

    // ---- steps ----

    // dex:group group-id:check group-label:"Check stock"
    // dex:explanation text:"Check that the source warehouse holds enough units, before anything changes."
    final class CheckSourceStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() { return retryingFor(STAGE_RETRY_WINDOW).onExecuteFailureProceedTo(MarkTransferFailed.class).build(); }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            int available = warehouses.getStock(request.sourceWarehouse(), request.productId());
            if (available < request.quantity()) {
                transferStatus.set(context, REFUSED);
                transferDetail.set(context, "Source " + request.sourceWarehouse() + " holds " + available
                        + " units, " + request.quantity() + " requested");
                return StepDecision.forceComplete(REFUSED);
            }
            stagesDone.set(context, 0);
            return StepDecision.goTo(WriteDispatchNote.class, request);
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() { return retryingFor(STAGE_RETRY_WINDOW).onExecuteFailureProceedTo(ReverseTransfer.class).build(); }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            warehouses.writeLedgerNote(request.sourceWarehouse(), dispatchRef(context), dispatchText(request));
            stagesDone.set(context, 1);
            return StepDecision.goTo(RemoveUnitsFromSource.class, request);
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Remove the units from the source warehouse."
    final class RemoveUnitsFromSource implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() { return retryingFor(STAGE_RETRY_WINDOW).onExecuteFailureProceedTo(ReverseTransfer.class).build(); }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            WarehouseSystem.RemoveResult result = warehouses.removeUnits(
                    request.sourceWarehouse(), request.productId(), request.quantity(), removeRef(context));
            if (result == WarehouseSystem.RemoveResult.INSUFFICIENT_STOCK) {
                // Stock changed after the check: refuse, undoing the dispatch note.
                reversalOutcome.set(context, REFUSED);
                transferDetail.set(context, "Source " + request.sourceWarehouse()
                        + " no longer holds enough units; undoing the transfer");
                return StepDecision.goTo(ReverseTransfer.class, request);
            }
            stagesDone.set(context, 2);
            return StepDecision.goTo(WriteArrivalNote.class, request);
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() { return retryingFor(STAGE_RETRY_WINDOW).onExecuteFailureProceedTo(ReverseTransfer.class).build(); }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            warehouses.writeLedgerNote(request.destinationWarehouse(), arrivalRef(context), arrivalText(request));
            stagesDone.set(context, 3);
            return StepDecision.goTo(AddUnitsToDestination.class, request);
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddUnitsToDestination implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() { return retryingFor(STAGE_RETRY_WINDOW).onExecuteFailureProceedTo(ReverseTransfer.class).build(); }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            warehouses.addUnits(request.destinationWarehouse(), request.productId(), request.quantity(), addRef(context));
            stagesDone.set(context, 4);
            transferStatus.set(context, COMPLETED);
            transferDetail.set(context, "Moved " + request.quantity() + " x " + request.productId());
            return StepDecision.forceComplete(COMPLETED);
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Reverse every stage already done, or possibly done, in the opposite order."
    final class ReverseTransfer implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return retryingFor(REVERSAL_RETRY_WINDOW).onExecuteFailureProceedTo(MarkReversalIncomplete.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            Integer done = stagesDone.get(context);
            // The stage after the last committed one may have been applied without our knowing: reverse it too.
            int highest = Math.min((done == null ? 0 : done) + 1, 4);
            for (int stage = highest; stage >= 1; stage--) {
                switch (stage) {
                    case 4 -> reverse(request.destinationWarehouse(), addRef(context));
                    case 3 -> reverse(request.destinationWarehouse(), arrivalRef(context));
                    case 2 -> reverse(request.sourceWarehouse(), removeRef(context));
                    default -> reverse(request.sourceWarehouse(), dispatchRef(context));
                }
            }
            if (REFUSED.equals(reversalOutcome.get(context))) {
                transferStatus.set(context, REFUSED);
                return StepDecision.forceComplete(REFUSED);
            }
            transferStatus.set(context, FAILED);
            transferDetail.set(context, "Warehouse system unavailable for over an hour; all stages reversed");
            return StepDecision.forceFail("transfer failed; stock and ledgers restored");
        }

        private void reverse(String warehouse, String originalRef) {
            warehouses.reverseOperation(warehouse, originalRef, originalRef + ":reversal");
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Mark a transfer failed when the stock check could not run; nothing had changed."
    final class MarkTransferFailed implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            transferStatus.set(context, FAILED);
            transferDetail.set(context, "Warehouse system unavailable for over an hour; nothing was changed");
            return StepDecision.forceFail("stock check unavailable; nothing changed");
        }
    }

    // dex:group group-id:transfer group-label:"Move stock"
    // dex:explanation text:"Mark a transfer failed when reversal could not finish within a day, for staff follow-up."
    final class MarkReversalIncomplete implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepDecision execute(Context context, TransferRequest request) {
            transferStatus.set(context, FAILED);
            transferDetail.set(context, "Reversal incomplete after 1 day; stock and ledgers need manual correction");
            return StepDecision.forceFail("reversal incomplete");
        }
    }
}
