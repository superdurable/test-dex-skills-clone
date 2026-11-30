package com.acme.transfer;

import io.superdurable.dex.*;
import java.time.Duration;

/**
 * One durable warehouse transfer: check stock, then four stages (dispatch note, remove units,
 * arrival note, add units). A stage that keeps failing for 1 hour triggers reversal of all stages
 * done so far (retried for 1 day), then the transfer is marked failed.
 */
public class TransferFlow implements Flow<TransferStage> {
    public static final String IN_PROGRESS = "in_progress";
    public static final String COMPLETED = "completed";
    public static final String REFUSED = "refused";
    public static final String FAILED = "failed";

    /** 1 hour per stage and 1 day for reversal; the env overrides exist only so tests need not wait. */
    static final Duration STAGE_RETRY_WINDOW = Duration.ofSeconds(
            Long.parseLong(System.getenv().getOrDefault("STAGE_RETRY_SECONDS", "3600")));
    static final Duration REVERSAL_RETRY_WINDOW = Duration.ofSeconds(
            Long.parseLong(System.getenv().getOrDefault("REVERSAL_RETRY_SECONDS", "86400")));

    static final String[] STAGES = {"check", "dispatch-note", "remove-units", "arrival-note", "add-units"};

    public final Attribute<String> status = Attribute.define("transfer-status", String.class);
    public final Attribute<String> detail = Attribute.define("transfer-detail", String.class);
    public final Attribute<Integer> stageAttr = Attribute.define("transfer-stage", Integer.class);

    private final WarehouseClient wh;
    private final CheckStock checkStock = new CheckStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveUnits removeUnits = new RemoveUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddUnits addUnits = new AddUnits();
    private final ReverseStages reverseStages = new ReverseStages();
    private final MarkReversalIncomplete markReversalIncomplete = new MarkReversalIncomplete();

    public TransferFlow(WarehouseClient wh) {
        this.wh = wh;
    }

    static String ref(String transferId, int stage) {
        return transferId + ":" + STAGES[stage];
    }

    static String reversalRef(String transferId, int stage) {
        return transferId + ":reverse:" + STAGES[stage];
    }

    @Override
    public StepList<TransferStage> getSteps() {
        return StepList.startStep(checkStock).otherSteps(writeDispatchNote, removeUnits, writeArrivalNote,
                addUnits, reverseStages, markReversalIncomplete);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, detail, stageAttr);
    }

    /** Keep trying a stage for up to 1 hour, then take the reversal route. */
    private static StepOptions stageOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofSeconds(60))
                .executeRetry(RetryPolicy.newBuilder()
                        .initialInterval(Duration.ofSeconds(1))
                        .backoffCoefficient(2.0)
                        .maximumInterval(Duration.ofSeconds(30))
                        .totalDuration(STAGE_RETRY_WINDOW)
                        .build())
                .onExecuteFailureProceedTo(ReverseStages.class)
                .build();
    }

    // dex:group group-id:check group-label:"Check"
    // dex:explanation text:"Refuse the transfer unless the source warehouse holds enough units."
    final class CheckStock implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            int units = wh.stock(r.source(), r.product());
            if (units < r.quantity()) {
                status.set(context, REFUSED);
                detail.set(context, "source holds " + units + " units, " + r.quantity() + " requested");
                return StepDecision.forceComplete(REFUSED);
            }
            stageAttr.set(context, 1);
            return StepDecision.goTo(WriteDispatchNote.class, new TransferStage(r, 1));
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            wh.writeNote(ref(r.transferId(), 1), r.transferId(), r.source(), "dispatch", r.product(), r.quantity(), r.note());
            stageAttr.set(context, 2);
            return StepDecision.goTo(RemoveUnits.class, new TransferStage(r, 2));
        }
    }

    // dex:group group-id:dispatch group-label:"Dispatch"
    // dex:explanation text:"Remove the units from the source warehouse."
    final class RemoveUnits implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            wh.removeUnits(ref(r.transferId(), 2), r.transferId(), r.source(), r.product(), r.quantity());
            stageAttr.set(context, 3);
            return StepDecision.goTo(WriteArrivalNote.class, new TransferStage(r, 3));
        }
    }

    // dex:group group-id:arrival group-label:"Arrival"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            wh.writeNote(ref(r.transferId(), 3), r.transferId(), r.destination(), "arrival", r.product(), r.quantity(), r.note());
            stageAttr.set(context, 4);
            return StepDecision.goTo(AddUnits.class, new TransferStage(r, 4));
        }
    }

    // dex:group group-id:arrival group-label:"Arrival"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddUnits implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() { return stageOptions(); }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            wh.addUnits(ref(r.transferId(), 4), r.transferId(), r.destination(), r.product(), r.quantity());
            stageAttr.set(context, 5);
            status.set(context, COMPLETED);
            detail.set(context, "transfer completed");
            return StepDecision.forceComplete(COMPLETED);
        }
    }

    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Reverse every stage that may have been applied, newest first, then mark the transfer failed."
    final class ReverseStages implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(120))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofMinutes(5))
                            .totalDuration(REVERSAL_RETRY_WINDOW)
                            .build())
                    .onExecuteFailureProceedTo(MarkReversalIncomplete.class)
                    .build();
        }

        public StepDecision execute(Context context, TransferStage in) {
            TransferRequest r = in.request();
            // The failing stage itself may have been applied before a timeout, so it is reversed too.
            // Reversing an operation that was never applied changes nothing.
            for (int s = in.stage(); s >= 1; s--) {
                wh.reverse(reversalRef(r.transferId(), s), ref(r.transferId(), s), r.transferId());
            }
            status.set(context, FAILED);
            detail.set(context, "stage '" + STAGES[in.stage()] + "' kept failing for 1 hour; all earlier changes reversed");
            return StepDecision.forceFail("transfer failed; reversed");
        }
    }

    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Record that the reversal itself could not be completed within a day."
    final class MarkReversalIncomplete implements Step<TransferStage> {
        public Class<TransferStage> getInputType() { return TransferStage.class; }

        public StepDecision execute(Context context, TransferStage in) {
            status.set(context, FAILED);
            detail.set(context, "reversal NOT completed after 1 day; manual reconciliation needed (stage " + in.stage() + ")");
            return StepDecision.forceFail("transfer failed; reversal incomplete");
        }
    }
}
