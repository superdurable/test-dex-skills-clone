package example.stocktransfer;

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

/** Moves stock in four stages and reverses them if a stage keeps failing. */
public class StockTransferFlow implements Flow<StockTransfer> {
    public static final Attribute<String> TRANSFER_STATUS = Attribute.define("transfer-status", String.class);

    private static final RetryPolicy REVERSAL_RETRY =
            RetryPolicy.newBuilder().totalDuration(Duration.ofDays(1)).build();

    private final FakeWarehouseService warehouse;
    private final CheckSourceStock checkSourceStock = new CheckSourceStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveSourceUnits removeSourceUnits = new RemoveSourceUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddDestinationUnits addDestinationUnits = new AddDestinationUnits();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();

    public StockTransferFlow(final FakeWarehouseService warehouse) {
        this.warehouse = warehouse;
    }

    @Override
    public StepList<StockTransfer> getSteps() {
        return StepList.startStep(checkSourceStock)
                .otherSteps(writeDispatchNote, removeSourceUnits, writeArrivalNote, addDestinationUnits, reverseTransfer);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(TRANSFER_STATUS);
    }

    /** Stable per run and per operation, so a retry never applies a change twice. */
    private static String operationReference(final Context context, final String operation) {
        return context.getFlowId() + "-" + operation;
    }

    private static StepOptions stageOptions() {
        return StepOptions.newBuilder()
                .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofHours(1)).build())
                .onExecuteFailureProceedTo(
                        ReverseTransfer.class,
                        StepOptions.newBuilder().executeRetry(REVERSAL_RETRY).build())
                .build();
    }

    // dex:group group-id:check group-label:"Check"
    // dex:explanation text:"Refuse the transfer when the source warehouse lacks units."
    final class CheckSourceStock implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            if (!warehouse.hasUnits(transfer.sourceWarehouse, transfer.product, transfer.quantity)) {
                TRANSFER_STATUS.set(context, "refused");
                return StepDecision.forceFail("the source warehouse does not have enough units");
            }
            TRANSFER_STATUS.set(context, "in-progress");
            return StepDecision.goTo(WriteDispatchNote.class, transfer);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Write the dispatch note in the source warehouse's ledger."
    final class WriteDispatchNote implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            warehouse.applyOperation(
                    FakeWarehouseService.WRITE_DISPATCH_NOTE,
                    operationReference(context, FakeWarehouseService.WRITE_DISPATCH_NOTE));
            return StepDecision.goTo(RemoveSourceUnits.class, transfer);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Remove the units from the source warehouse."
    final class RemoveSourceUnits implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            warehouse.applyOperation(
                    FakeWarehouseService.REMOVE_SOURCE_UNITS,
                    operationReference(context, FakeWarehouseService.REMOVE_SOURCE_UNITS));
            return StepDecision.goTo(WriteArrivalNote.class, transfer);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Write the arrival note in the destination warehouse's ledger."
    final class WriteArrivalNote implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            warehouse.applyOperation(
                    FakeWarehouseService.WRITE_ARRIVAL_NOTE,
                    operationReference(context, FakeWarehouseService.WRITE_ARRIVAL_NOTE));
            return StepDecision.goTo(AddDestinationUnits.class, transfer);
        }
    }

    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddDestinationUnits implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stageOptions();
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            warehouse.applyOperation(
                    FakeWarehouseService.ADD_DESTINATION_UNITS,
                    operationReference(context, FakeWarehouseService.ADD_DESTINATION_UNITS));
            TRANSFER_STATUS.set(context, "completed");
            return StepDecision.gracefulComplete("moved " + transfer.quantity + " " + transfer.product);
        }
    }

    // dex:group group-id:reversal group-label:"Reversal"
    // dex:explanation text:"Undo every stage in reverse order, then fail the transfer."
    final class ReverseTransfer implements Step<StockTransfer> {
        @Override
        public Class<StockTransfer> getInputType() {
            return StockTransfer.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(REVERSAL_RETRY).build();
        }

        @Override
        public StepDecision execute(final Context context, final StockTransfer transfer) {
            // Each undo does nothing when its stage was never applied.
            final String[] stages = {
                FakeWarehouseService.ADD_DESTINATION_UNITS,
                FakeWarehouseService.WRITE_ARRIVAL_NOTE,
                FakeWarehouseService.REMOVE_SOURCE_UNITS,
                FakeWarehouseService.WRITE_DISPATCH_NOTE,
            };
            for (final String stage : stages) {
                warehouse.undoOperation(
                        stage, operationReference(context, stage), context.getFlowId() + "-undo-" + stage);
            }
            TRANSFER_STATUS.set(context, "failed");
            return StepDecision.forceFail("the transfer failed and every stage was reversed");
        }
    }
}
