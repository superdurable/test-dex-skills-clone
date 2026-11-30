package transfer;

import io.superdurable.dex.*;
import java.time.Duration;

public class TransferFlow implements Flow<TransferFlow.Request> {
    public record Request(String source, String destination, String product, long quantity, String note) { }
    public record Rollback(Request request, int lastStage) { }
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> detail = Attribute.define("detail", String.class);
    private final Warehouse warehouse;
    public TransferFlow(Warehouse warehouse) { this.warehouse = warehouse; }
    private final Initialize initialize = new Initialize();
    private final Check check = new Check();
    private final Dispatch dispatch = new Dispatch();
    private final Remove remove = new Remove();
    private final Arrival arrival = new Arrival();
    private final Add add = new Add();
    private final CheckFailed checkFailed = new CheckFailed();
    private final DispatchFailed dispatchFailed = new DispatchFailed();
    private final RemoveFailed removeFailed = new RemoveFailed();
    private final ArrivalFailed arrivalFailed = new ArrivalFailed();
    private final AddFailed addFailed = new AddFailed();
    private final Reverse reverse = new Reverse();
    private final ReverseFailed reverseFailed = new ReverseFailed();
    public StepList<Request> getSteps() { return StepList.startStep(initialize).otherSteps(check, dispatch, remove, arrival, add, checkFailed, dispatchFailed, removeFailed, arrivalFailed, addFailed, reverse, reverseFailed); }
    public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(status, detail); }
    private String ref(Context c, int stage, boolean undo) { return c.getFlowId() + "/" + c.getRunId() + "/" + (undo ? "undo/" : "apply/") + stage; }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Record the transfer and begin the stock check."
    final class Initialize implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { status.set(c, "in progress"); return StepDecision.goTo(Check.class, r); }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Check source stock before any changes."
    final class Check implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(CheckFailed.class).build(); }
        public StepDecision execute(Context c, Request r) {
            if (warehouse.available(r.source(), r.product()) < r.quantity()) { status.set(c, "refused"); detail.set(c, "insufficient stock"); return StepDecision.gracefulComplete("refused"); }
            return StepDecision.goTo(Dispatch.class, r);
        }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Write the source dispatch note."
    final class Dispatch implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(DispatchFailed.class).build(); }
        public StepDecision execute(Context c, Request r) { warehouse.apply(r, 0, ref(c, 0, false)); return StepDecision.goTo(Remove.class, r); }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Remove stock from the source."
    final class Remove implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(RemoveFailed.class).build(); }
        public StepDecision execute(Context c, Request r) { warehouse.apply(r, 1, ref(c, 1, false)); return StepDecision.goTo(Arrival.class, r); }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Write the destination arrival note."
    final class Arrival implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(ArrivalFailed.class).build(); }
        public StepDecision execute(Context c, Request r) { warehouse.apply(r, 2, ref(c, 2, false)); return StepDecision.goTo(Add.class, r); }
    }
    // dex:group group-id:transfer group-label:"Transfer"
    // dex:explanation text:"Add destination stock and complete the transfer."
    final class Add implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofHours(1)).build()).onExecuteFailureProceedTo(AddFailed.class).build(); }
        public StepDecision execute(Context c, Request r) { warehouse.apply(r, 3, ref(c, 3, false)); status.set(c, "completed"); return StepDecision.gracefulComplete("completed"); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Record an unavailable stock check."
    final class CheckFailed implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { status.set(c, "failed"); detail.set(c, "stock check unavailable"); return StepDecision.gracefulComplete("failed"); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Begin recovery after dispatch failure."
    final class DispatchFailed implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { detail.set(c, "reversing"); return StepDecision.goTo(Reverse.class, new Rollback(r, 0)); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Begin recovery after source removal failure."
    final class RemoveFailed implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { detail.set(c, "reversing"); return StepDecision.goTo(Reverse.class, new Rollback(r, 1)); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Begin recovery after arrival failure."
    final class ArrivalFailed implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { detail.set(c, "reversing"); return StepDecision.goTo(Reverse.class, new Rollback(r, 2)); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Begin recovery after destination addition failure."
    final class AddFailed implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) { detail.set(c, "reversing"); return StepDecision.goTo(Reverse.class, new Rollback(r, 3)); }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Reconcile the uncertain stage and undo all stages in reverse order."
    final class Reverse implements Step<Rollback> {
        public Class<Rollback> getInputType() { return Rollback.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(1000000).initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofSeconds(30)).totalDuration(Duration.ofDays(1)).build()).onExecuteFailureProceedTo(ReverseFailed.class).build(); }
        public StepDecision execute(Context c, Rollback b) {
            warehouse.apply(b.request(), b.lastStage(), ref(c, b.lastStage(), false));
            for (int i = b.lastStage(); i >= 0; i--) warehouse.undo(b.request(), i, ref(c, i, true));
            status.set(c, "failed"); detail.set(c, "reversed"); return StepDecision.gracefulComplete("failed");
        }
    }
    // dex:group group-id:recovery group-label:"Recovery"
    // dex:explanation text:"Expose that automated reversal did not finish."
    final class ReverseFailed implements Step<Rollback> {
        public Class<Rollback> getInputType() { return Rollback.class; }
        public StepDecision execute(Context c, Rollback b) { status.set(c, "failed"); detail.set(c, "reversal unresolved; manual reconciliation required"); return StepDecision.gracefulComplete("failed"); }
    }
}
