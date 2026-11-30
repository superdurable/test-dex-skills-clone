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
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public final class TransferFlow implements Flow<TransferRequest> {
    public static final Duration FORWARD_BUDGET = Duration.ofHours(1);
    public static final Duration REVERSAL_BUDGET = Duration.ofDays(1);

    public enum Status { IN_PROGRESS, COMPLETED, REFUSED, FAILED }
    public enum Reversal { CONFIRMED, UNCONFIRMED }

    enum Operation {
        DISPATCH_NOTE("/warehouse/ledger-notes", true, "dispatch"),
        REMOVE_STOCK("/warehouse/stock/removals", true, null),
        ARRIVAL_NOTE("/warehouse/ledger-notes", false, "arrival"),
        ADD_STOCK("/warehouse/stock/additions", false, null);

        final String path;
        final boolean source;
        final String noteType;

        Operation(String path, boolean source, String noteType) {
            this.path = path;
            this.source = source;
            this.noteType = noteType;
        }

        String reference(String id) {
            return "transfer:" + id + ":" + name().toLowerCase(Locale.ROOT);
        }
    }

    public record State(Status status, String stage, Reversal reversal, String reason) {
        static State inProgress(String stage) {
            return new State(Status.IN_PROGRESS, stage, null, null);
        }
    }

    final Attribute<State> state = Attribute.define("transfer-state", State.class);
    final Attribute<TransferRequest> request = Attribute.define("transfer-request", TransferRequest.class);

    private final WarehouseClient warehouse;
    private final Duration forwardBudget;
    private final Duration reversalBudget;

    private final CheckStock checkStock = new CheckStock();
    private final WriteDispatchNote dispatch = new WriteDispatchNote();
    private final RemoveStock removal = new RemoveStock();
    private final WriteArrivalNote arrival = new WriteArrivalNote();
    private final AddStock addition = new AddStock();
    private final StockCheckFailed stockCheckFailed = new StockCheckFailed();
    private final BeginReversal beginReversal = new BeginReversal();
    private final ReverseTransfer reverseTransfer = new ReverseTransfer();
    private final ReversalFailed reversalFailed = new ReversalFailed();

    TransferFlow(WarehouseClient warehouse, Duration forwardBudget, Duration reversalBudget) {
        this.warehouse = warehouse;
        this.forwardBudget = forwardBudget;
        this.reversalBudget = reversalBudget;
    }

    @Override
    public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkStock).otherSteps(dispatch, removal, arrival, addition,
                stockCheckFailed, beginReversal, reverseTransfer, reversalFailed);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, request);
    }

    private RetryPolicy retryFor(Duration budget) {
        return RetryPolicy.newBuilder().totalDuration(budget).maximumInterval(Duration.ofSeconds(15)).build();
    }

    private Duration attemptTimeout(Context context, Duration budget) {
        if (context.isCancellationRequested()) {
            throw new IllegalStateException("Dex cancelled the warehouse attempt");
        }
        Duration remaining = Duration.between(Instant.now(), context.getFirstAttemptAt().plus(budget));
        if (remaining.isNegative() || remaining.isZero()) {
            throw new IllegalStateException("Warehouse retry budget exhausted");
        }
        return remaining.compareTo(WarehouseClient.REQUEST_TIMEOUT) < 0 ? remaining : WarehouseClient.REQUEST_TIMEOUT;
    }

    private void apply(Context context, TransferRequest transfer, Operation operation) {
        warehouse.write(context.getFlowId(), transfer, operation, attemptTimeout(context, forwardBudget));
    }

    // dex:group group-id:check group-label:"Check source stock"
    // dex:explanation text:"Check whether the source has enough units before changing either warehouse."
    final class CheckStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(forwardBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(StockCheckFailed.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            long units = warehouse.stock(transfer, attemptTimeout(context, forwardBudget));
            if (units < transfer.quantity()) {
                State refused = new State(Status.REFUSED, "CHECK_STOCK", null, "Insufficient source stock");
                state.set(context, refused);
                return StepDecision.forceComplete(refused);
            }
            state.set(context, State.inProgress("DISPATCH_NOTE"));
            return StepDecision.goTo(WriteDispatchNote.class, transfer);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Write a dispatch note in the source warehouse ledger."
    final class WriteDispatchNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(forwardBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            apply(context, transfer, Operation.DISPATCH_NOTE);
            state.set(context, State.inProgress("REMOVE_STOCK"));
            return StepDecision.goTo(RemoveStock.class, transfer);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Remove the units from the source warehouse."
    final class RemoveStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(forwardBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            apply(context, transfer, Operation.REMOVE_STOCK);
            state.set(context, State.inProgress("ARRIVAL_NOTE"));
            return StepDecision.goTo(WriteArrivalNote.class, transfer);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Write an arrival note in the destination warehouse ledger."
    final class WriteArrivalNote implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(forwardBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            apply(context, transfer, Operation.ARRIVAL_NOTE);
            state.set(context, State.inProgress("ADD_STOCK"));
            return StepDecision.goTo(AddStock.class, transfer);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
    final class AddStock implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(forwardBudget))
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(BeginReversal.class).build();
        }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            apply(context, transfer, Operation.ADD_STOCK);
            State completed = new State(Status.COMPLETED, "ADD_STOCK", null, null);
            state.set(context, completed);
            return StepDecision.forceComplete(completed);
        }
    }

    // dex:group group-id:check group-label:"Check source stock"
    // dex:explanation text:"Record a failure when the source stock check cannot be completed."
    final class StockCheckFailed implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            String reason = "Could not check source stock within the retry budget";
            state.set(context, new State(Status.FAILED, "CHECK_STOCK", null, reason));
            return StepDecision.forceFail(reason);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Record which forward stage failed and start reversal."
    final class BeginReversal implements Step<TransferRequest> {
        @Override
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }

        @Override
        public StepDecision execute(Context context, TransferRequest transfer) {
            Operation failedOperation = Operation.valueOf(state.get(context).stage());
            String reason = "Forward stage exhausted its retry budget: " + failedOperation;
            state.set(context, new State(Status.IN_PROGRESS, "REVERSING", null, reason));
            return StepDecision.goTo(ReverseTransfer.class, failedOperation);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Reverse each possibly applied operation using its original reference."
    final class ReverseTransfer implements Step<Operation> {
        @Override
        public Class<Operation> getInputType() { return Operation.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeRetry(retryFor(reversalBudget))
                    .executeMethodTimeout(Duration.ofSeconds(50))
                    .onExecuteFailureProceedTo(ReversalFailed.class).build();
        }

        @Override
        public StepDecision execute(Context context, Operation failedOperation) {
            Operation[] operations = Operation.values();
            Integer checkpoint = context.getLastHeartbeatValue(Integer.class);
            int confirmed = checkpoint == null ? 0 : checkpoint;
            List<String> outstanding = new ArrayList<>();
            // Include the failed stage because the warehouse may have applied it before a timeout.
            for (int index = failedOperation.ordinal(); index >= 0; index--) {
                int operationBit = 1 << index;
                if ((confirmed & operationBit) != 0) {
                    continue;
                }
                Operation operation = operations[index];
                Duration timeout = attemptTimeout(context, reversalBudget);
                try {
                    warehouse.reverse(context.getFlowId(), operation, timeout);
                } catch (IllegalStateException failure) {
                    outstanding.add(operation + " (" + failure.getMessage() + ")");
                    continue;
                }
                confirmed |= operationBit;
                context.recordHeartbeat(confirmed);
            }
            if (!outstanding.isEmpty()) {
                throw new IllegalStateException("Unconfirmed reversals: " + String.join(", ", outstanding));
            }
            String reason = state.get(context).reason();
            state.set(context, new State(Status.FAILED, "REVERSING", Reversal.CONFIRMED, reason));
            return StepDecision.forceFail(reason);
        }
    }

    // dex:group group-id:move group-label:"Move stock"
    // dex:explanation text:"Record that rollback could not be confirmed within its retry budget."
    final class ReversalFailed implements Step<Operation> {
        @Override
        public Class<Operation> getInputType() { return Operation.class; }

        @Override
        public StepDecision execute(Context context, Operation failedOperation) {
            String reason = state.get(context).reason() + ". Reversal could not be confirmed";
            state.set(context, new State(Status.FAILED, "REVERSING", Reversal.UNCONFIRMED, reason));
            return StepDecision.forceFail(reason);
        }
    }
}
