package com.acme.transfers;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeIndex;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;

import java.time.Duration;
import java.util.Map;

/**
 * One run moves one quantity of one product between two warehouses.
 *
 * <p>Status values (staff-facing, attribute {@code transfer-status}): IN_PROGRESS, COMPLETED,
 * REFUSED, FAILED. Warehouse references are derived from the transfer ID and the stage, so every
 * retry, and every reversal, repeats the same reference and is applied at most once.
 */
public class StockTransferFlow implements Flow<StockTransferFlow.TransferRequest> {

    public static final String IN_PROGRESS = "IN_PROGRESS";
    public static final String COMPLETED = "COMPLETED";
    public static final String REFUSED = "REFUSED";
    public static final String FAILED = "FAILED";

    public record TransferRequest(
            String transferId,
            String productId,
            String sourceWarehouseId,
            String destinationWarehouseId,
            int quantity,
            String note) {
    }

    public record TransferResult(String status, String detail) {
    }

    // dex:indexed-attribute attribute-key:transfer-status index-key:keyword1 index-type:keyword value-type:string description:"Transfer status: IN_PROGRESS, COMPLETED, REFUSED or FAILED"
    public final Attribute<String> status = Attribute.define(
            "transfer-status", String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<String> detail = Attribute.define("transfer-detail", String.class);
    public final Attribute<Integer> reachedStage = Attribute.define("reached-stage", Integer.class);
    public final Attribute<TransferRequest> request = Attribute.define("transfer-request", TransferRequest.class);

    private static final String STAGE_DISPATCH_NOTE = ":dispatch-note";
    private static final String STAGE_REMOVE = ":remove-source";
    private static final String STAGE_ARRIVAL_NOTE = ":arrival-note";
    private static final String STAGE_ADD = ":add-destination";
    private static final String REVERSE = ":reverse";

    private static final RetryPolicy STAGE_RETRY = RetryPolicy.newBuilder()
            .initialInterval(Duration.ofSeconds(5))
            .backoffCoefficient(2.0)
            .maximumInterval(Duration.ofMinutes(5))
            .totalDuration(Duration.ofHours(1))
            .build();

    private static final RetryPolicy REVERSAL_RETRY = RetryPolicy.newBuilder()
            .initialInterval(Duration.ofSeconds(5))
            .backoffCoefficient(2.0)
            .maximumInterval(Duration.ofMinutes(15))
            .totalDuration(Duration.ofDays(1))
            .build();

    private final WarehouseService warehouse;

    private final CheckSourceStock checkSourceStock = new CheckSourceStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveFromSource removeFromSource = new RemoveFromSource();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddToDestination addToDestination = new AddToDestination();
    private final ReverseAndFail reverseAndFail = new ReverseAndFail();
    private final ReverseAndRefuse reverseAndRefuse = new ReverseAndRefuse();
    private final RecordReversalIncomplete recordReversalIncomplete = new RecordReversalIncomplete();

    public StockTransferFlow(WarehouseService warehouse) {
        this.warehouse = warehouse;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkSourceStock).otherSteps(
                writeDispatchNote, removeFromSource, writeArrivalNote, addToDestination,
                reverseAndFail, reverseAndRefuse, recordReversalIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, detail, reachedStage, request);
    }

    // ---- reference helpers: stable across retries because they derive from the transfer ID only

    private static String ref(TransferRequest r, String stage) {
        return r.transferId() + stage;
    }

    private static String dispatchText(TransferRequest r) {
        return "Dispatch " + r.quantity() + " x " + r.productId() + " to " + r.destinationWarehouseId()
                + " (transfer " + r.transferId() + ")" + noteSuffix(r);
    }

    private static String arrivalText(TransferRequest r) {
        return "Arrival " + r.quantity() + " x " + r.productId() + " from " + r.sourceWarehouseId()
                + " (transfer " + r.transferId() + ")" + noteSuffix(r);
    }

    private static String noteSuffix(TransferRequest r) {
        return r.note() == null || r.note().isBlank() ? "" : ": " + r.note();
    }

    private static StepOptions.Builder stageOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofSeconds(30))
                .executeRetry(STAGE_RETRY);
    }

    // ---- Steps

    // dex:group group-id:check group-label:"Check stock"
    // dex:explanation text:"Refuse the transfer, changing nothing, when the source warehouse lacks the units."
    final class CheckSourceStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions().onExecuteFailureProceedTo(ReverseAndFail.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest input) {
            status.set(context, IN_PROGRESS);
            if (input.quantity() <= 0
                    || input.sourceWarehouseId().equals(input.destinationWarehouseId())) {
                return refuse(context, "invalid transfer: quantity must be positive and warehouses must differ");
            }
            int available = warehouse.getStock(input.sourceWarehouseId(), input.productId());
            if (available < input.quantity()) {
                return refuse(context, "source has " + available + " units, " + input.quantity() + " requested");
            }
            reachedStage.set(context, 1);
            return StepDecision.goTo(WriteDispatchNote.class, input);
        }

        private StepDecision refuse(Context context, String reason) {
            status.set(context, REFUSED);
            detail.set(context, reason);
            return StepDecision.forceComplete(new TransferResult(REFUSED, reason));
        }
    }

    // dex:group group-id:source group-label:"Source warehouse"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions().onExecuteFailureProceedTo(ReverseAndFail.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest input) {
            warehouse.writeLedgerNote(ref(input, STAGE_DISPATCH_NOTE), input.sourceWarehouseId(), dispatchText(input));
            reachedStage.set(context, 2);
            return StepDecision.goTo(RemoveFromSource.class, input);
        }
    }

    // dex:group group-id:source group-label:"Source warehouse"
    // dex:explanation text:"Remove the units from the source warehouse, or refuse when it no longer has them."
    final class RemoveFromSource implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions().onExecuteFailureProceedTo(ReverseAndFail.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest input) {
            WarehouseService.RemoveResult result = warehouse.removeStock(
                    ref(input, STAGE_REMOVE), input.sourceWarehouseId(), input.productId(), input.quantity());
            if (result == WarehouseService.RemoveResult.INSUFFICIENT_STOCK) {
                return StepDecision.goTo(ReverseAndRefuse.class, null);
            }
            reachedStage.set(context, 3);
            return StepDecision.goTo(WriteArrivalNote.class, input);
        }
    }

    // dex:group group-id:destination group-label:"Destination warehouse"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions().onExecuteFailureProceedTo(ReverseAndFail.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest input) {
            warehouse.writeLedgerNote(ref(input, STAGE_ARRIVAL_NOTE), input.destinationWarehouseId(), arrivalText(input));
            reachedStage.set(context, 4);
            return StepDecision.goTo(AddToDestination.class, input);
        }
    }

    // dex:group group-id:destination group-label:"Destination warehouse"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddToDestination implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions().onExecuteFailureProceedTo(ReverseAndFail.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest input) {
            warehouse.addStock(ref(input, STAGE_ADD), input.destinationWarehouseId(), input.productId(), input.quantity());
            status.set(context, COMPLETED);
            detail.set(context, "transferred");
            return StepDecision.forceComplete(new TransferResult(COMPLETED, "transferred"));
        }
    }

    // dex:group group-id:destination group-label:"Destination warehouse"
    // dex:explanation text:"Reverse every stage that may have been applied, then mark the transfer failed."
    final class ReverseAndFail implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return reversalOptions().onExecuteFailureProceedTo(RecordReversalIncomplete.class).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            reverseStages(context);
            String reason = "a warehouse stage failed after retrying for 1 hour; all earlier stages were reversed";
            status.set(context, FAILED);
            detail.set(context, reason);
            return StepDecision.forceFail(reason);
        }
    }

    // dex:group group-id:destination group-label:"Destination warehouse"
    // dex:explanation text:"Reverse the stages already done, then mark the transfer refused."
    final class ReverseAndRefuse implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return reversalOptions().onExecuteFailureProceedTo(RecordReversalIncomplete.class).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            reverseStages(context);
            String reason = "source warehouse no longer had enough units; earlier stages were reversed";
            status.set(context, REFUSED);
            detail.set(context, reason);
            return StepDecision.forceComplete(new TransferResult(REFUSED, reason));
        }
    }

    // dex:group group-id:destination group-label:"Destination warehouse"
    // dex:explanation text:"Record that the reversal itself could not finish within one day."
    final class RecordReversalIncomplete implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            String reason = "reversal did not finish within 1 day; stock and ledgers need manual correction";
            status.set(context, FAILED);
            detail.set(context, reason);
            return StepDecision.forceFail(reason);
        }
    }

    private static StepOptions.Builder reversalOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofSeconds(60))
                .executeRetry(REVERSAL_RETRY);
    }

    /**
     * Reverses stages reached..1 in reverse order. The stage that failed may have been applied
     * before its response was lost, so it is reversed too; reversing a never-applied reference is
     * a no-op at the warehouse, and every reversal reference is stable, so retries apply nothing twice.
     */
    private void reverseStages(Context context) {
        TransferRequest r = request.get(context);
        Integer reached = reachedStage.get(context);
        for (int stage = reached == null ? 0 : reached; stage >= 1; stage--) {
            switch (stage) {
                case 4 -> warehouse.reverseAddStock(
                        ref(r, STAGE_ADD + REVERSE), ref(r, STAGE_ADD), r.destinationWarehouseId());
                case 3 -> warehouse.reverseLedgerNote(
                        ref(r, STAGE_ARRIVAL_NOTE + REVERSE), ref(r, STAGE_ARRIVAL_NOTE), r.destinationWarehouseId());
                case 2 -> warehouse.reverseRemoveStock(
                        ref(r, STAGE_REMOVE + REVERSE), ref(r, STAGE_REMOVE), r.sourceWarehouseId());
                default -> warehouse.reverseLedgerNote(
                        ref(r, STAGE_DISPATCH_NOTE + REVERSE), ref(r, STAGE_DISPATCH_NOTE), r.sourceWarehouseId());
            }
        }
    }

    // ---- Dex Web views

    // dex:field attribute-key:transfer-detail value-type:string editable:false description:"Outcome detail"
    @RPC(name = "GetDexSummary")
    public RPCResult<Map<String, Object>> GetDexSummary(Context context) {
        String d = detail.get(context);
        return RPCResult.of(Map.<String, Object>of("transfer-detail", d == null ? "" : d));
    }

    // dex:field attribute-key:transfer-status value-type:string editable:false description:"Transfer status" ui-slot:status
    // dex:field attribute-key:transfer-detail value-type:string editable:false description:"Outcome detail"
    // dex:field attribute-key:reached-stage value-type:int64 editable:false description:"Highest warehouse stage started (1-4)"
    @RPC(name = "GetDexDisplay")
    public RPCResult<Map<String, Object>> GetDexDisplay(Context context) {
        String s = status.get(context);
        String d = detail.get(context);
        Integer g = reachedStage.get(context);
        return RPCResult.of(Map.<String, Object>of(
                "transfer-status", s == null ? IN_PROGRESS : s,
                "transfer-detail", d == null ? "" : d,
                "reached-stage", g == null ? 0 : g));
    }
}
