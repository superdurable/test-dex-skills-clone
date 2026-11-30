package warehouse;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.time.Duration;

public final class TransferFlow implements Flow<TransferFlow.TransferRequest> {
    private static final RetryPolicy WAREHOUSE_RETRY = RetryPolicy.newBuilder()
            .totalDuration(Duration.ofHours(1))
            .maximumInterval(Duration.ofSeconds(30))
            .build();
    private static final RetryPolicy REVERSAL_RETRY = RetryPolicy.newBuilder()
            .totalDuration(Duration.ofDays(1))
            .maximumInterval(Duration.ofMinutes(1))
            .build();

    public static final String STOCK_CHECK = "check_source_stock";

    public record TransferRequest(
            String sourceWarehouse, String destinationWarehouse, String product,
            long quantity, String note) {

        public TransferRequest {
            if (sourceWarehouse == null || sourceWarehouse.isBlank()
                    || destinationWarehouse == null || destinationWarehouse.isBlank()
                    || product == null || product.isBlank()) {
                throw new IllegalArgumentException("Both warehouses and the product are required.");
            }
            if (sourceWarehouse.equals(destinationWarehouse)) {
                throw new IllegalArgumentException("Choose distinct source and destination warehouses.");
            }
            if (quantity <= 0) {
                throw new IllegalArgumentException("Quantity must be a positive integer.");
            }
        }
    }

    public record State(String status, String stage, String reversal, String detail) {
        static State inProgress(String stage) {
            return new State("in_progress", stage, null, null);
        }
    }

    enum Stage {
        DISPATCH("dispatch_note", "/warehouse/ledger-notes", true, "dispatch"),
        REMOVE("remove_source_units", "/warehouse/stock/removals", true, null),
        ARRIVAL("arrival_note", "/warehouse/ledger-notes", false, "arrival"),
        ADD("add_destination_units", "/warehouse/stock/additions", false, null);

        final String name;
        final String path;
        final boolean atSource;
        final String noteType;

        Stage(String name, String path, boolean atSource, String noteType) {
            this.name = name;
            this.path = path;
            this.atSource = atSource;
            this.noteType = noteType;
        }

        String reference(String transferId) {
            return transferId + ":" + name;
        }
    }

    public final Attribute<TransferRequest> request = Attribute.define("transfer-request", TransferRequest.class);
    public final Attribute<State> state = Attribute.define("transfer-state", State.class);

    private final WarehouseClient warehouse;
    private final CheckSourceStock checkSourceStock = new CheckSourceStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveSourceUnits removeSourceUnits = new RemoveSourceUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddDestinationUnits addDestinationUnits = new AddDestinationUnits();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final RecordCheckFailure recordCheckFailure = new RecordCheckFailure();
    private final RecordReversalFailure recordReversalFailure = new RecordReversalFailure();

    TransferFlow(WarehouseClient warehouse) {
        this.warehouse = warehouse;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(request, state);
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkSourceStock).otherSteps(writeDispatchNote, removeSourceUnits,
                writeArrivalNote, addDestinationUnits, reverseTransfer, recordCheckFailure,
                recordReversalFailure);
    }

    // dex:group group-id:stock-check group-label:"Stock check"
    // dex:explanation text:"Read source stock and refuse the transfer if it cannot cover the requested quantity."
    final class CheckSourceStock implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(20))
                    .executeRetry(WAREHOUSE_RETRY)
                    .onExecuteFailureProceedTo(RecordCheckFailure.class)
                    .build();
        }

        public StepDecision execute(Context context, TransferRequest transfer) {
            long available;
            try {
                available = warehouse.sourceUnits(transfer);
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            } catch (InterruptedException canceled) {
                throw interrupted(canceled);
            }
            if (available < transfer.quantity()) {
                state.set(context, new State("refused", STOCK_CHECK, null,
                        "The source warehouse has only " + available + " units."));
                return StepDecision.gracefulComplete();
            }
            state.set(context, State.inProgress(Stage.DISPATCH.name));
            return StepDecision.goTo(WriteDispatchNote.class, Stage.DISPATCH);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepOptions getStepOptions() {
            return mutationOptions().onExecuteFailureProceedTo(ReverseTransfer.class).build();
        }

        public StepDecision execute(Context context, Stage stage) {
            apply(context, stage);
            state.set(context, State.inProgress(Stage.REMOVE.name));
            return StepDecision.goTo(RemoveSourceUnits.class, Stage.REMOVE);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Remove the transferred units from the source warehouse."
    final class RemoveSourceUnits implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepOptions getStepOptions() {
            return mutationOptions().onExecuteFailureProceedTo(ReverseTransfer.class).build();
        }

        public StepDecision execute(Context context, Stage stage) {
            apply(context, stage);
            state.set(context, State.inProgress(Stage.ARRIVAL.name));
            return StepDecision.goTo(WriteArrivalNote.class, Stage.ARRIVAL);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepOptions getStepOptions() {
            return mutationOptions().onExecuteFailureProceedTo(ReverseTransfer.class).build();
        }

        public StepDecision execute(Context context, Stage stage) {
            apply(context, stage);
            state.set(context, State.inProgress(Stage.ADD.name));
            return StepDecision.goTo(AddDestinationUnits.class, Stage.ADD);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Add the transferred units to the destination warehouse."
    final class AddDestinationUnits implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepOptions getStepOptions() {
            return mutationOptions().onExecuteFailureProceedTo(ReverseTransfer.class).build();
        }

        public StepDecision execute(Context context, Stage stage) {
            apply(context, stage);
            state.set(context, new State("completed", null, null, null));
            return StepDecision.gracefulComplete();
        }
    }

    // dex:group group-id:stock-check group-label:"Stock check"
    // dex:explanation text:"Record failure after the stock check exhausts retries."
    final class RecordCheckFailure implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        public StepDecision execute(Context context, TransferRequest transfer) {
            String detail = "The warehouse stock check exhausted its retry budget.";
            state.set(context, new State("failed", STOCK_CHECK, null, detail));
            return StepDecision.forceFail(detail);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Reverse the failed mutation and all previously attempted mutations."
    final class ReverseTransfer implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(50))
                    .executeRetry(REVERSAL_RETRY)
                    .onExecuteFailureProceedTo(RecordReversalFailure.class)
                    .build();
        }

        public Wait waitFor(Context context, Stage stage) {
            state.set(context, new State("in_progress", stage.name, "in_progress",
                    "The warehouse stage exhausted its retry budget."));
            // Reversal can be a no-op. Let a canceled in-flight mutation settle first.
            return Wait.until(Timer.byDuration(Duration.ofSeconds(15), "warehouse-settle"));
        }

        public StepDecision execute(Context context, Stage stage) {
            Stage[] stages = Stage.values();
            IOException retryFailure = null;
            for (int index = stage.ordinal(); index >= 0; index--) {
                try {
                    warehouse.reverse(context.getFlowId(), stages[index]);
                } catch (IOException failure) {
                    if (retryFailure == null) {
                        retryFailure = failure;
                    } else {
                        retryFailure.addSuppressed(failure);
                    }
                } catch (InterruptedException canceled) {
                    throw interrupted(canceled);
                }
            }
            if (retryFailure != null) {
                throw new UncheckedIOException(retryFailure);
            }
            String detail = "The warehouse stage exhausted its retry budget and its effects were reversed.";
            state.set(context, new State("failed", stage.name, "confirmed", detail));
            return StepDecision.forceFail(detail);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer stock"
    // dex:explanation text:"Record that the reversal budget expired before all reversals were confirmed."
    final class RecordReversalFailure implements Step<Stage> {
        public Class<Stage> getInputType() { return Stage.class; }

        public StepDecision execute(Context context, Stage stage) {
            String detail = "The reversal retry budget expired before all reversals were confirmed.";
            state.set(context, new State("failed", stage.name, "unconfirmed", detail));
            return StepDecision.forceFail(detail);
        }
    }

    private static StepOptions.Builder mutationOptions() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofSeconds(20))
                .executeRetry(WAREHOUSE_RETRY);
    }

    private void apply(Context context, Stage stage) {
        try {
            warehouse.apply(context.getFlowId(), request.get(context), stage);
        } catch (IOException failure) {
            throw new UncheckedIOException(failure);
        } catch (InterruptedException canceled) {
            throw interrupted(canceled);
        }
    }

    private static IllegalStateException interrupted(InterruptedException canceled) {
        Thread.currentThread().interrupt();
        return new IllegalStateException("Warehouse attempt interrupted.", canceled);
    }
}
