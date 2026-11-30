package com.acme.transfer;

import io.superdurable.dex.*;
import java.time.Duration;

/**
 * One durable warehouse transfer. Stages: dispatch note, remove units, arrival note, add units.
 * Each stage retries for up to 1 hour; on exhaustion Compensate reverses everything (retrying up to 1 day).
 * Every warehouse call uses a reference derived from the Flow ID, so repeats are never applied twice.
 */
public class TransferFlow implements Flow<TransferRequest> {
    public static final String IN_PROGRESS = "IN_PROGRESS";
    public static final String COMPLETED = "COMPLETED";
    public static final String REFUSED = "REFUSED";
    public static final String FAILED = "FAILED";

    static final Duration STAGE_BUDGET = Duration.ofHours(1);
    static final Duration REVERSAL_BUDGET = Duration.ofDays(1);

    public final Attribute<String> status = Attribute.define("transfer-status", String.class);
    public final Attribute<String> stage = Attribute.define("transfer-stage", String.class);
    public final Attribute<String> detail = Attribute.define("transfer-detail", String.class);

    private final WarehouseClient warehouse;
    private final CheckStock checkStock = new CheckStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveUnits removeUnits = new RemoveUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddUnits addUnits = new AddUnits();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final MarkReversalIncomplete markReversalIncomplete = new MarkReversalIncomplete();

    public TransferFlow(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkStock).otherSteps(writeDispatchNote, removeUnits, writeArrivalNote,
                addUnits, reverseTransfer, markReversalIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, stage, detail);
    }

    static String ref(Context c, String what) {
        return c.getFlowId() + "-" + what;
    }

    static StepOptions stageOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofMinutes(1))
                .executeRetry(RetryPolicy.newBuilder()
                        .initialInterval(Duration.ofSeconds(1))
                        .maximumInterval(Duration.ofSeconds(30))
                        .totalDuration(STAGE_BUDGET).build())
                .onExecuteFailureProceedTo(ReverseTransfer.class)
                .build();
    }

    // dex:group group-id:check group-label:"Check"
    // dex:explanation text:"Refuse the transfer when the source warehouse lacks the units."
    final class CheckStock implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferRequest t) {
            long units = warehouse.stock(t.source, t.product);
            if (units < t.quantity) {
                status.set(context, REFUSED);
                detail.set(context, "source holds " + units + " units, " + t.quantity + " requested");
                return StepDecision.gracefulComplete(REFUSED);
            }
            stage.set(context, "dispatch-note");
            return StepDecision.goTo(WriteDispatchNote.class, t);
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferRequest t) {
            warehouse.ledgerNote(ref(context, "dispatch-note"), context.getFlowId(), t.source, "dispatch",
                    t.product, t.quantity, t.note);
            stage.set(context, "remove-units");
            return StepDecision.goTo(RemoveUnits.class, t);
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Remove the units from the source warehouse."
    final class RemoveUnits implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferRequest t) {
            warehouse.removeUnits(ref(context, "remove-units"), context.getFlowId(), t.source, t.product, t.quantity);
            stage.set(context, "arrival-note");
            return StepDecision.goTo(WriteArrivalNote.class, t);
        }
    }

    // dex:group group-id:arrival group-label:"Arrival"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferRequest t) {
            warehouse.ledgerNote(ref(context, "arrival-note"), context.getFlowId(), t.destination, "arrival",
                    t.product, t.quantity, t.note);
            stage.set(context, "add-units");
            return StepDecision.goTo(AddUnits.class, t);
        }
    }

    // dex:group group-id:arrival group-label:"Arrival"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddUnits implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferRequest t) {
            warehouse.addUnits(ref(context, "add-units"), context.getFlowId(), t.destination, t.product, t.quantity);
            stage.set(context, "done");
            status.set(context, COMPLETED);
            return StepDecision.gracefulComplete(COMPLETED);
        }
    }

    // dex:group group-id:rollback group-label:"Rollback"
    // dex:explanation text:"Reverse every stage in opposite order, then mark the transfer failed."
    final class ReverseTransfer implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofMinutes(1))
                            .totalDuration(REVERSAL_BUDGET).build())
                    .onExecuteFailureProceedTo(MarkReversalIncomplete.class)
                    .build();
        }

        public StepDecision execute(Context context, TransferRequest t) {
            // Reversing an operation that never applied changes nothing, so every stage is reversed,
            // including the one that failed (its outcome may be unknown after a timeout).
            String id = context.getFlowId();
            String[] stages = {"add-units", "arrival-note", "remove-units", "dispatch-note"};
            for (String s : stages) {
                warehouse.reverse(ref(context, "reverse-" + s), ref(context, s), id);
            }
            status.set(context, FAILED);
            stage.set(context, "reversed");
            detail.set(context, "a stage kept failing; all stages were reversed");
            return StepDecision.gracefulComplete(FAILED);
        }
    }

    // dex:group group-id:rollback group-label:"Rollback"
    // dex:explanation text:"Record that the reversal could not be completed within a day."
    final class MarkReversalIncomplete implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        public StepDecision execute(Context context, TransferRequest t) {
            status.set(context, FAILED);
            stage.set(context, "reversal-incomplete");
            detail.set(context, "reversal did not finish within 1 day; manual reconciliation needed");
            return StepDecision.gracefulComplete(FAILED);
        }
    }
}
