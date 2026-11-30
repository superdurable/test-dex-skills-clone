package warehouse;

import io.superdurable.dex.*;
import java.time.Duration;

public class TransferFlow implements Flow<TransferRequest> {
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> detail = Attribute.define("detail", String.class);
    private final Warehouse warehouse;
    public TransferFlow(Warehouse warehouse) { this.warehouse = warehouse; }
    private final CheckStock checkStock = new CheckStock();
    private final Dispatch dispatch = new Dispatch();
    private final RecoverDispatch recoverDispatch = new RecoverDispatch();
    private final Remove remove = new Remove();
    private final RecoverRemove recoverRemove = new RecoverRemove();
    private final Arrival arrival = new Arrival();
    private final RecoverArrival recoverArrival = new RecoverArrival();
    private final Add add = new Add();
    private final RecoverAdd recoverAdd = new RecoverAdd();
    private final RecoveryExhausted recoveryExhausted = new RecoveryExhausted();
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(status, detail); }
    @Override public StepList<TransferRequest> getSteps() {
        return StepList.startStep(checkStock).otherSteps(dispatch, remove, arrival, add,
                recoverDispatch, recoverRemove, recoverArrival, recoverAdd, recoveryExhausted);
    }
    private String ref(Context c, String op) { return c.getFlowId() + ":" + op; }
    // dex:group group-id:check group-label:"Check stock"
    // dex:explanation text:"Check the source balance before making changes."
    final class CheckStock implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepDecision execute(Context c, TransferRequest t) {
            status.set(c, "in progress");
            if (t == null || t.source() == null || t.source().isBlank() || t.destination() == null || t.destination().isBlank()
                || t.source().equals(t.destination()) || t.product() == null || t.product().isBlank() || t.quantity() <= 0) {
                status.set(c, "refused"); detail.set(c, "Invalid transfer"); return StepDecision.gracefulComplete("refused");
            }
            if (warehouse.available(t.source(), t.product()) < t.quantity()) {
                status.set(c, "refused"); detail.set(c, "Insufficient stock"); return StepDecision.gracefulComplete("refused");
            }
            return StepDecision.goTo(Dispatch.class, t);
        }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Perform the dispatch operation."
    final class Dispatch implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(RecoverDispatch.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.dispatch(t, ref(c, "dispatch"));
            return StepDecision.goTo(Remove.class, t);
        }
    }
    // dex:group group-id:recovery group-label:"Reverse transfer"
    // dex:explanation text:"Resolve and reverse the dispatch operation and earlier operations."
    final class RecoverDispatch implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build()).onExecuteFailureProceedTo(RecoveryExhausted.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.dispatch(t, ref(c, "dispatch"));
            warehouse.undoDispatch(t, ref(c, "undo-dispatch"));
            status.set(c, "failed"); detail.set(c, "Transfer reversed"); return StepDecision.gracefulComplete("failed");
        }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Perform the remove operation."
    final class Remove implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(RecoverRemove.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.remove(t, ref(c, "remove"));
            return StepDecision.goTo(Arrival.class, t);
        }
    }
    // dex:group group-id:recovery group-label:"Reverse transfer"
    // dex:explanation text:"Resolve and reverse the remove operation and earlier operations."
    final class RecoverRemove implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build()).onExecuteFailureProceedTo(RecoveryExhausted.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.remove(t, ref(c, "remove"));
            warehouse.undoRemove(t, ref(c, "undo-remove"));
            warehouse.undoDispatch(t, ref(c, "undo-dispatch"));
            status.set(c, "failed"); detail.set(c, "Transfer reversed"); return StepDecision.gracefulComplete("failed");
        }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Perform the arrival operation."
    final class Arrival implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(RecoverArrival.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.arrival(t, ref(c, "arrival"));
            return StepDecision.goTo(Add.class, t);
        }
    }
    // dex:group group-id:recovery group-label:"Reverse transfer"
    // dex:explanation text:"Resolve and reverse the arrival operation and earlier operations."
    final class RecoverArrival implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build()).onExecuteFailureProceedTo(RecoveryExhausted.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.arrival(t, ref(c, "arrival"));
            warehouse.undoArrival(t, ref(c, "undo-arrival"));
            warehouse.undoRemove(t, ref(c, "undo-remove"));
            warehouse.undoDispatch(t, ref(c, "undo-dispatch"));
            status.set(c, "failed"); detail.set(c, "Transfer reversed"); return StepDecision.gracefulComplete("failed");
        }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Perform the add operation."
    final class Add implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(RecoverAdd.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.add(t, ref(c, "add"));
            status.set(c, "completed"); return StepDecision.gracefulComplete("completed");
        }
    }
    // dex:group group-id:recovery group-label:"Reverse transfer"
    // dex:explanation text:"Resolve and reverse the add operation and earlier operations."
    final class RecoverAdd implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30)).executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(2)).maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build()).onExecuteFailureProceedTo(RecoveryExhausted.class).build(); }
        public StepDecision execute(Context c, TransferRequest t) {
            warehouse.add(t, ref(c, "add"));
            warehouse.undoAdd(t, ref(c, "undo-add"));
            warehouse.undoArrival(t, ref(c, "undo-arrival"));
            warehouse.undoRemove(t, ref(c, "undo-remove"));
            warehouse.undoDispatch(t, ref(c, "undo-dispatch"));
            status.set(c, "failed"); detail.set(c, "Transfer reversed"); return StepDecision.gracefulComplete("failed");
        }
    }
    // dex:group group-id:recovery group-label:"Reverse transfer"
    // dex:explanation text:"Record that reversal could not be confirmed."
    final class RecoveryExhausted implements Step<TransferRequest> {
        public Class<TransferRequest> getInputType() { return TransferRequest.class; }
        public StepDecision execute(Context c, TransferRequest t) {
            status.set(c, "failed"); detail.set(c, "Reversal unresolved; manual reconciliation required");
            return StepDecision.gracefulComplete("failed");
        }
    }
}
