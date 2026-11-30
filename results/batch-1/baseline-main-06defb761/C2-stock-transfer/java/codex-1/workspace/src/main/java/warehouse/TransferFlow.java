package warehouse;

import io.superdurable.dex.*;
import java.time.Duration;

public class TransferFlow implements Flow<Transfer> {
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> detail = Attribute.define("detail", String.class);
    private final Warehouse warehouse;
    private final Check check = new Check();
    private final Dispatch dispatch = new Dispatch();
    private final Remove remove = new Remove();
    private final Arrival arrival = new Arrival();
    private final Add add = new Add();
    private final UndoDispatch undoDispatch = new UndoDispatch();
    private final UndoRemove undoRemove = new UndoRemove();
    private final UndoArrival undoArrival = new UndoArrival();
    private final UndoAdd undoAdd = new UndoAdd();
    private final RecoveryExhausted recoveryExhausted = new RecoveryExhausted();
    private final CheckFailed checkFailed = new CheckFailed();

    public TransferFlow(Warehouse warehouse) { this.warehouse = warehouse; }
    @Override public StepList<Transfer> getSteps() {
        return StepList.startStep(check).otherSteps(dispatch, remove, arrival, add,
                undoDispatch, undoRemove, undoArrival, undoAdd, recoveryExhausted, checkFailed);
    }
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(status, detail); }

    private StepOptions forward(Class<? extends Step<Transfer>> recovery) {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(30))
            .executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1))
                .maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build())
            .onExecuteFailureProceedTo(recovery).build();
    }
    private StepOptions rollback() {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofMinutes(2))
            .executeRetry(RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1))
                .maximumInterval(Duration.ofMinutes(1)).totalDuration(Duration.ofDays(1)).build())
            .onExecuteFailureProceedTo(RecoveryExhausted.class).build();
    }
    private String ref(Context c, int stage, String direction) {
        return c.getFlowId() + "/" + stage + "/" + direction;
    }
    private StepDecision apply(Context c, Transfer t, int stage, Class<? extends Step<Transfer>> next) {
        warehouse.apply(stage, t, ref(c, stage, "forward"));
        if (next == null) {
            status.set(c, "completed");
            return StepDecision.gracefulComplete();
        }
        return StepDecision.goTo(next, t);
    }
    // Resolve the uncertain failed stage by replaying the same forward reference,
    // then undo every possible effect in reverse order, using independent undo keys.
    private StepDecision undo(Context c, Transfer t, int last) {
        warehouse.apply(last, t, ref(c, last, "forward"));
        for (int stage = last; stage >= 0; stage--)
            warehouse.reverse(stage, t, ref(c, stage, "reverse"));
        status.set(c, "failed");
        detail.set(c, "Transfer failed; reversal completed");
        return StepDecision.gracefulComplete();
    }
    abstract class TransferStep implements Step<Transfer> {
        @Override public Class<Transfer> getInputType() { return Transfer.class; }
    }
    final class Check extends TransferStep {
        @Override public StepOptions getStepOptions() { return forward(CheckFailed.class); }
        @Override public StepDecision execute(Context c, Transfer t) {
            if (warehouse.available(t) < t.quantity()) {
                status.set(c, "refused"); detail.set(c, "Insufficient stock");
                return StepDecision.gracefulComplete();
            }
            return StepDecision.goTo(Dispatch.class, t);
        }
    }
    final class CheckFailed extends TransferStep {
        @Override public StepDecision execute(Context c, Transfer t) {
            status.set(c, "failed"); detail.set(c, "Stock check unavailable");
            return StepDecision.gracefulComplete();
        }
    }
    final class Dispatch extends TransferStep {
        @Override public StepOptions getStepOptions() { return forward(UndoDispatch.class); }
        @Override public StepDecision execute(Context c, Transfer t) { return apply(c,t,0,Remove.class); }
    }
    final class Remove extends TransferStep {
        @Override public StepOptions getStepOptions() { return forward(UndoRemove.class); }
        @Override public StepDecision execute(Context c, Transfer t) { return apply(c,t,1,Arrival.class); }
    }
    final class Arrival extends TransferStep {
        @Override public StepOptions getStepOptions() { return forward(UndoArrival.class); }
        @Override public StepDecision execute(Context c, Transfer t) { return apply(c,t,2,Add.class); }
    }
    final class Add extends TransferStep {
        @Override public StepOptions getStepOptions() { return forward(UndoAdd.class); }
        @Override public StepDecision execute(Context c, Transfer t) { return apply(c,t,3,null); }
    }
    abstract class Undo extends TransferStep {
        @Override public StepOptions getStepOptions() { return rollback(); }
    }
    final class UndoDispatch extends Undo { public StepDecision execute(Context c, Transfer t) { return undo(c,t,0); } }
    final class UndoRemove extends Undo { public StepDecision execute(Context c, Transfer t) { return undo(c,t,1); } }
    final class UndoArrival extends Undo { public StepDecision execute(Context c, Transfer t) { return undo(c,t,2); } }
    final class UndoAdd extends Undo { public StepDecision execute(Context c, Transfer t) { return undo(c,t,3); } }
    final class RecoveryExhausted extends TransferStep {
        public StepDecision execute(Context c, Transfer t) {
            status.set(c, "failed"); detail.set(c, "Reversal deadline exhausted; reconciliation required");
            return StepDecision.gracefulComplete();
        }
    }
}
