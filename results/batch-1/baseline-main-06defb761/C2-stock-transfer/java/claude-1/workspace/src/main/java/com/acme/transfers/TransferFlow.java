package com.acme.transfers;

import io.superdurable.dex.Attribute;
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
 * One durable stock transfer between two warehouses.
 *
 * <pre>
 * CheckStock -> WriteDispatchNote -> RemoveSourceUnits -> WriteArrivalNote -> AddDestinationUnits
 *      | any stage still failing after 1 hour (or source short at removal)
 *      v
 * ReverseTransfer (up to 1 day) -> FAILED (or REFUSED) ;  if that also runs out: MarkReversalIncomplete
 * </pre>
 */
public class TransferFlow implements Flow<TransferRequest> {

    static final Duration STAGE_RETRY_WINDOW = Duration.ofHours(1);
    static final Duration REVERSAL_RETRY_WINDOW = Duration.ofDays(1);
    private static final Duration ATTEMPT_TIMEOUT = Duration.ofSeconds(30);

    /** IN_PROGRESS, COMPLETED, REFUSED or FAILED. Set to IN_PROGRESS when the Flow starts. */
    public final Attribute<String> transferStatus = Attribute.define("transfer-status", String.class);
    /** Human-readable stage or reason. */
    public final Attribute<String> transferDetail = Attribute.define("transfer-detail", String.class);
    /**
     * Highest stage (1..4) that has been handed to the warehouse system and so may have been
     * applied, including one whose call timed out. Written together with the decision that
     * schedules the stage. 0 means nothing was ever sent.
     */
    public final Attribute<Integer> reachedStage = Attribute.define("reached-stage", Integer.class);
    /** Set to REFUSED when the source turned out short at removal time. */
    public final Attribute<String> endingOutcome = Attribute.define("ending-outcome", String.class);

    private final WarehouseSystem warehouse;

    private final CheckStock checkStock = new CheckStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveSourceUnits removeSourceUnits = new RemoveSourceUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddDestinationUnits addDestinationUnits = new AddDestinationUnits();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final MarkReversalIncomplete markReversalIncomplete = new MarkReversalIncomplete();

    public TransferFlow(WarehouseSystem warehouse) {
        this.warehouse = warehouse;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkStock).otherSteps(
                writeDispatchNote, removeSourceUnits, writeArrivalNote, addDestinationUnits,
                reverseTransfer, markReversalIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(transferStatus, transferDetail, reachedStage, endingOutcome);
    }

    // ---- references: derived from durable data, identical on every attempt ----

    static String dispatchNoteRef(TransferRequest r) {
        return r.transferId() + ":dispatch-note";
    }

    static String removeRef(TransferRequest r) {
        return r.transferId() + ":remove-units";
    }

    static String arrivalNoteRef(TransferRequest r) {
        return r.transferId() + ":arrival-note";
    }

    static String addRef(TransferRequest r) {
        return r.transferId() + ":add-units";
    }

    static String reversalRef(String originalRef) {
        return originalRef + ":reverse";
    }

    private static String describe(TransferRequest r) {
        String text = "transfer " + r.transferId() + ": " + r.quantity() + " x " + r.productId()
                + " from " + r.sourceWarehouse() + " to " + r.destinationWarehouse();
        return r.note() == null || r.note().isBlank() ? text : text + " (" + r.note() + ")";
    }

    private static StepOptions stageOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(ATTEMPT_TIMEOUT)
                .executeRetry(RetryPolicy.newBuilder()
                        .initialInterval(Duration.ofSeconds(1))
                        .backoffCoefficient(2.0)
                        .maximumInterval(Duration.ofMinutes(1))
                        .totalDuration(STAGE_RETRY_WINDOW)
                        .build())
                .onExecuteFailureProceedTo(ReverseTransfer.class)
                .build();
    }

    // ---- stages ----

    /** Pre-check. Changes nothing in the warehouses. */
    final class CheckStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            int available = warehouse.getAvailableUnits(r.sourceWarehouse(), r.productId());
            if (available < r.quantity()) {
                transferStatus.set(context, TransferStatusView.REFUSED);
                transferDetail.set(context, "source has " + available + " units, " + r.quantity() + " requested");
                return StepDecision.forceComplete(TransferStatusView.REFUSED);
            }
            transferDetail.set(context, "writing dispatch note");
            reachedStage.set(context, 1);
            return StepDecision.goTo(WriteDispatchNote.class, r);
        }
    }

    final class WriteDispatchNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            warehouse.writeLedgerNote(r.sourceWarehouse(), dispatchNoteRef(r), "DISPATCH " + describe(r));
            transferDetail.set(context, "removing units from source");
            reachedStage.set(context, 2);
            return StepDecision.goTo(RemoveSourceUnits.class, r);
        }
    }

    final class RemoveSourceUnits implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            StockResult result = warehouse.removeUnits(
                    r.sourceWarehouse(), r.productId(), r.quantity(), removeRef(r));
            if (result == StockResult.INSUFFICIENT_STOCK) {
                // Stock dropped between the check and the removal. Undo the dispatch note.
                endingOutcome.set(context, TransferStatusView.REFUSED);
                transferDetail.set(context, "source ran short; undoing dispatch note");
                return StepDecision.goTo(ReverseTransfer.class, r);
            }
            transferDetail.set(context, "writing arrival note");
            reachedStage.set(context, 3);
            return StepDecision.goTo(WriteArrivalNote.class, r);
        }
    }

    final class WriteArrivalNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            warehouse.writeLedgerNote(r.destinationWarehouse(), arrivalNoteRef(r), "ARRIVAL " + describe(r));
            transferDetail.set(context, "adding units to destination");
            reachedStage.set(context, 4);
            return StepDecision.goTo(AddDestinationUnits.class, r);
        }
    }

    final class AddDestinationUnits implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            warehouse.addUnits(r.destinationWarehouse(), r.productId(), r.quantity(), addRef(r));
            transferStatus.set(context, TransferStatusView.COMPLETED);
            transferDetail.set(context, "all four stages done");
            return StepDecision.forceComplete(TransferStatusView.COMPLETED);
        }
    }

    // ---- reversal ----

    /**
     * Reverses, newest first, every stage that was sent to the warehouse system. The stage that
     * was running when the failure hit is included because a timeout may hide an applied change;
     * reversing an operation that was never applied does nothing. Every reversal has its own
     * stable reference, so repeating this whole Step applies no reversal twice.
     */
    final class ReverseTransfer implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(ATTEMPT_TIMEOUT)
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofMinutes(5))
                            .totalDuration(REVERSAL_RETRY_WINDOW)
                            .build())
                    .onExecuteFailureProceedTo(MarkReversalIncomplete.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            Integer reached = reachedStage.get(context);
            int stage = reached == null ? 0 : reached;
            if (stage >= 4) {
                warehouse.reverseOperation(addRef(r), reversalRef(addRef(r)));
            }
            if (stage >= 3) {
                warehouse.reverseOperation(arrivalNoteRef(r), reversalRef(arrivalNoteRef(r)));
            }
            if (stage >= 2) {
                warehouse.reverseOperation(removeRef(r), reversalRef(removeRef(r)));
            }
            if (stage >= 1) {
                warehouse.reverseOperation(dispatchNoteRef(r), reversalRef(dispatchNoteRef(r)));
            }
            if (TransferStatusView.REFUSED.equals(endingOutcome.get(context))) {
                transferStatus.set(context, TransferStatusView.REFUSED);
                transferDetail.set(context, "source ran short at removal; all stages reversed");
                return StepDecision.forceComplete(TransferStatusView.REFUSED);
            }
            transferStatus.set(context, TransferStatusView.FAILED);
            transferDetail.set(context, "a stage failed for over an hour; all stages reversed");
            return StepDecision.forceFail("transfer " + r.transferId() + " failed and was reversed");
        }
    }

    /** Last resort when even the day-long reversal gave up: stay visible as failed for operators. */
    final class MarkReversalIncomplete implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() {
            return TransferRequest.class;
        }

        @Override
        public StepDecision execute(Context context, TransferRequest r) {
            transferStatus.set(context, TransferStatusView.FAILED);
            transferDetail.set(context, "REVERSAL INCOMPLETE: stock or ledgers may not be restored; manual action needed");
            return StepDecision.forceFail("transfer " + r.transferId() + " failed and reversal did not finish");
        }
    }
}
