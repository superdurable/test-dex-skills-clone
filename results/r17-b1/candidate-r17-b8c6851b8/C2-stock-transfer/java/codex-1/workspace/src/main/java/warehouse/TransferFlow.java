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

import java.time.Duration;
import java.util.EnumSet;
import java.util.Locale;
import java.util.Set;

public final class TransferFlow implements Flow<TransferFlow.Request> {
    public record Request(String sourceWarehouse, String destinationWarehouse,
                          String product, long quantity, String note) {
        public Request {
            requireName(sourceWarehouse, "Source warehouse");
            requireName(destinationWarehouse, "Destination warehouse");
            requireName(product, "Product");
            if (sourceWarehouse.equals(destinationWarehouse)) {
                throw new IllegalArgumentException("Source and destination must differ");
            }
            if (quantity <= 0) {
                throw new IllegalArgumentException("Quantity must be positive");
            }
        }

        private static void requireName(String value, String field) {
            if (value == null || value.isBlank()) {
                throw new IllegalArgumentException(field + " is required");
            }
        }
    }

    public enum Status { IN_PROGRESS, COMPLETED, REFUSED, FAILED }
    public enum Reversal { NOT_NEEDED, IN_PROGRESS, CONFIRMED, UNCONFIRMED }

    public record State(Status status, String stage, Reversal reversal, String reason) {
        static State inProgress(String stage) {
            return new State(Status.IN_PROGRESS, stage, Reversal.NOT_NEEDED, null);
        }
    }

    enum Operation {
        DISPATCH_NOTE, REMOVE_UNITS, ARRIVAL_NOTE, ADD_UNITS;

        String reference(String transferId) {
            return transferId + ":" + name().toLowerCase(Locale.ROOT);
        }
    }

    private static final Operation[] REVERSE_ORDER = {
            Operation.ADD_UNITS, Operation.ARRIVAL_NOTE, Operation.REMOVE_UNITS, Operation.DISPATCH_NOTE
    };

    public final Attribute<State> state = Attribute.define("transfer-state", State.class);
    private final CheckSourceStock checkSourceStock = new CheckSourceStock();
    private final WriteDispatchNote writeDispatchNote = new WriteDispatchNote();
    private final RemoveSourceUnits removeSourceUnits = new RemoveSourceUnits();
    private final WriteArrivalNote writeArrivalNote = new WriteArrivalNote();
    private final AddDestinationUnits addDestinationUnits = new AddDestinationUnits();
    private final RecordStockCheckFailure recordStockCheckFailure = new RecordStockCheckFailure();
    private final BeginReversal beginReversal = new BeginReversal();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final RecordReversalFailure recordReversalFailure = new RecordReversalFailure();

    private final WarehouseClient warehouse;
    private final Duration stageBudget;
    private final Duration reversalBudget;

    TransferFlow(WarehouseClient warehouse) {
        this(warehouse, Duration.ofHours(1), Duration.ofDays(1));
    }

    TransferFlow(WarehouseClient warehouse, Duration stageBudget, Duration reversalBudget) {
        this.warehouse = warehouse;
        this.stageBudget = stageBudget;
        this.reversalBudget = reversalBudget;
    }

    @Override
    public StepList<Request> getSteps() {
        return StepList.startStep(checkSourceStock).otherSteps(writeDispatchNote, removeSourceUnits,
                writeArrivalNote, addDestinationUnits, recordStockCheckFailure, beginReversal,
                reverseTransfer, recordReversalFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state);
    }

    private RetryPolicy retryFor(Duration budget) {
        return RetryPolicy.newBuilder()
                .initialInterval(Duration.ofSeconds(1))
                .maximumInterval(Duration.ofSeconds(15))
                .totalDuration(budget)
                .build();
    }

    // dex:group group-id:stock-check group-label:"Stock check"
    // dex:explanation text:"Read available source stock and refuse the transfer if it is insufficient."
    final class CheckSourceStock implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(stageBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(RecordStockCheckFailure.class).build();
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            long available = warehouse.stock(request.sourceWarehouse(), request.product());
            if (available < request.quantity()) {
                State result = new State(Status.REFUSED, "CHECK_SOURCE_STOCK", Reversal.NOT_NEEDED,
                        "Insufficient source stock. Available units: " + available);
                state.set(context, result);
                return StepDecision.gracefulComplete(result);
            }
            state.set(context, State.inProgress(Operation.DISPATCH_NOTE.name()));
            return StepDecision.goTo(WriteDispatchNote.class, request);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Write the dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(stageBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            warehouse.write(Operation.DISPATCH_NOTE, context.getFlowId(), request);
            state.set(context, State.inProgress(Operation.REMOVE_UNITS.name()));
            return StepDecision.goTo(RemoveSourceUnits.class, request);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Remove the quantity from the source warehouse stock."
    final class RemoveSourceUnits implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(stageBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            warehouse.write(Operation.REMOVE_UNITS, context.getFlowId(), request);
            state.set(context, State.inProgress(Operation.ARRIVAL_NOTE.name()));
            return StepDecision.goTo(WriteArrivalNote.class, request);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Write the arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(stageBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            warehouse.write(Operation.ARRIVAL_NOTE, context.getFlowId(), request);
            state.set(context, State.inProgress(Operation.ADD_UNITS.name()));
            return StepDecision.goTo(AddDestinationUnits.class, request);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Add the quantity to destination stock and complete the transfer."
    final class AddDestinationUnits implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(stageBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            warehouse.write(Operation.ADD_UNITS, context.getFlowId(), request);
            State result = new State(Status.COMPLETED, Operation.ADD_UNITS.name(), Reversal.NOT_NEEDED, null);
            state.set(context, result);
            return StepDecision.gracefulComplete(result);
        }
    }

    // dex:group group-id:stock-check group-label:"Stock check"
    // dex:explanation text:"Record that the source stock check exhausted its retries."
    final class RecordStockCheckFailure implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            String reason = "Source stock could not be checked within the retry budget";
            state.set(context, new State(Status.FAILED, "CHECK_SOURCE_STOCK", Reversal.NOT_NEEDED, reason));
            return StepDecision.forceFail(reason);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Record the failed stage before starting reversal."
    final class BeginReversal implements Step<Request> {
        @Override
        public Class<Request> getInputType() {
            return Request.class;
        }

        @Override
        public StepDecision execute(Context context, Request request) {
            String stage = state.get(context).stage();
            state.set(context, new State(Status.IN_PROGRESS, stage, Reversal.IN_PROGRESS,
                    "Warehouse stage exhausted its retry budget"));
            return StepDecision.goTo(ReverseTransfer.class, Operation.valueOf(stage));
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Reverse the failed operation and the preceding operations using their original references."
    final class ReverseTransfer implements Step<Operation> {
        @Override
        public Class<Operation> getInputType() {
            return Operation.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(reversalBudget))
                    .executeMethodTimeout(Duration.ofSeconds(50))
                    .onExecuteFailureProceedTo(RecordReversalFailure.class).build();
        }

        @Override
        public StepDecision execute(Context context, Operation failedOperation) {
            Set<Operation> confirmed = EnumSet.noneOf(Operation.class);
            if (context.hasLastHeartbeatValue()) {
                for (Operation operation : context.getLastHeartbeatValue(Operation[].class)) {
                    confirmed.add(operation);
                }
            }

            WarehouseClient.WarehouseException retry = null;
            for (Operation operation : REVERSE_ORDER) {
                if (operation.ordinal() > failedOperation.ordinal() || confirmed.contains(operation)) {
                    continue;
                }
                try {
                    warehouse.reverse(operation, context.getFlowId());
                    confirmed.add(operation);
                    context.recordHeartbeat(confirmed.toArray(Operation[]::new));
                } catch (WarehouseClient.WarehouseException unavailable) {
                    retry = unavailable;
                }
            }
            if (retry != null) {
                throw retry;
            }
            String reason = "Warehouse stage failed and all reversals were confirmed";
            state.set(context, new State(Status.FAILED, failedOperation.name(), Reversal.CONFIRMED, reason));
            return StepDecision.forceFail(reason);
        }
    }

    // dex:group group-id:move-stock group-label:"Move stock"
    // dex:explanation text:"Record that some reversals could not be confirmed within the retry budget."
    final class RecordReversalFailure implements Step<Operation> {
        @Override
        public Class<Operation> getInputType() {
            return Operation.class;
        }

        @Override
        public StepDecision execute(Context context, Operation failedOperation) {
            String reason = "Reversal retry budget exhausted. Warehouse restoration is unconfirmed";
            state.set(context, new State(Status.FAILED, failedOperation.name(), Reversal.UNCONFIRMED, reason));
            return StepDecision.forceFail(reason);
        }
    }
}
