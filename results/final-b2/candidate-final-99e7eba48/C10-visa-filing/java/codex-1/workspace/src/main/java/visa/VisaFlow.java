package visa;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;

public class VisaFlow implements Flow<VisaFlow.Application> {
    public record Application(String applicationNumber, String traveler, List<String> documents) {}
    public record Observation(String status) {}
    public final Attribute<Application> application = Attribute.define("application", Application.class);
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Channel<String> checkFinished = Channel.define("check-finished", String.class);
    public final Channel<String> slots = Channel.define("pickup-slots", String.class);
    public final Stream<String> changes = Stream.define("check-changes", String.class, 1L << 20);
    private volatile Client client;
    public void setClient(Client client) { this.client = client; }
    private final Submit submit = new Submit(); private final PollCheck poll = new PollCheck();
    private final AwaitCheck await = new AwaitCheck(); private final AwaitPickup pickup = new AwaitPickup();
    private final SubmissionFailed failed = new SubmissionFailed(); private final Expire expire = new Expire();
    public StepList<Application> getSteps() { return StepList.startStep(submit).otherSteps(poll, await, pickup, failed, expire); }
    public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(application,status,checkStatus,caseNumber,pickupSlot,checkFinished,slots,changes); }
    @RPC(lockAttributes={"status", "check-status"})
    public void recordCheckObservation(Context c, Observation observation) {
        if (!"checking".equals(status.get(c))) return;
        String s = observation.status();
        if (!List.of("received", "in review", "approved", "refused").contains(s)) throw new IllegalArgumentException("invalid portal status");
        if (!s.equals(checkStatus.get(c))) { checkStatus.set(c,s); }
        if (s.equals("approved") || s.equals("refused")) checkFinished.publish(c,s);
    }
    @RPC(lockAttributes={"status"})
    public void choosePickupSlot(Context c, String slot) {
        if (!"awaiting pickup".equals(status.get(c))) throw new IllegalStateException("application is not awaiting pickup");
        if (slot == null || slot.isBlank()) throw new IllegalArgumentException("slot required");
        slots.publish(c, slot);
    }
    @Override public StepDecision handleTimeout(Context c) { return StepDecision.goTo(Expire.class, null); }
    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit with a stable portal reference and at most five attempts."
    final class Submit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).totalDuration(Duration.ofMinutes(10)).build()).onExecuteFailureProceedTo(SubmissionFailed.class).build(); }
        public StepDecision execute(Context c, Application a) {
            application.set(c,a); status.set(c,"submitting");
            String number = Services.submit(a, c.getFlowId());
            caseNumber.set(c,number); status.set(c,"checking");
            return StepDecision.goToMany(StepMovement.of(PollCheck.class,number), StepMovement.of(AwaitCheck.class,number));
        }
    }
    // dex:group group-id:check group-label:"Check"
    // dex:explanation text:"Poll the portal and persist each observed status."
    final class PollCheck implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofDays(4)).heartbeatTimeout(Duration.ofMinutes(2)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).totalDuration(Duration.ofDays(4)).build()).build(); }
        public StepDecision execute(Context c, String number) {
            String previous = c.getLastHeartbeatValue(String.class);
            while (!c.isCancellationRequested()) {
                String s = Services.lookup(number);
                client.invokeRPC(client.newRpcStub(VisaFlow.class,c.getFlowId())::recordCheckObservation,new Observation(s));
                if (!s.equals(previous)) changes.write(c,s);
                previous = s; c.recordHeartbeat(s);
                if (s.equals("approved") || s.equals("refused")) return StepDecision.deadEnd();
                try { Thread.sleep(Duration.ofSeconds(30).toMillis()); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return StepDecision.deadEnd(); }
            }
            return StepDecision.deadEnd();
        }
    }
    // dex:group group-id:check group-label:"Check"
    // dex:explanation text:"Race the terminal check result against the three-day deadline."
    final class AwaitCheck implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build(); }
        public Wait waitFor(Context c,String n) { return Wait.anyOf(checkFinished.forOne(), Timer.byDuration(Duration.ofDays(3))); }
        public StepDecision execute(Context c,String n) {
            if (c.hasTimerFired()) { status.set(c,"check overdue"); Services.notifyStaff(c.getFlowId(),"check overdue"); return StepDecision.gracefulComplete("check overdue").withCancelingSiblingSteps(PollCheck.class); }
            String s=checkFinished.getConditionResults(c).get(0);
            if (s.equals("refused")) { status.set(c,"refused"); return StepDecision.gracefulComplete("refused").withCancelingSiblingSteps(PollCheck.class); }
            status.set(c,"awaiting pickup"); return StepDecision.goTo(AwaitPickup.class,null).withCancelingSiblingSteps(PollCheck.class);
        }
    }
    // dex:group group-id:pickup group-label:"Pickup"
    // dex:explanation text:"Wait for the traveler to choose a pickup slot."
    final class AwaitPickup implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build(); }
        public Wait waitFor(Context c,Void v) { return Wait.until(slots.forOne()); }
        public StepDecision execute(Context c,Void v) { pickupSlot.set(c,slots.getConditionResults(c).get(0)); status.set(c,"finished"); return StepDecision.gracefulComplete("finished"); }
    }
    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record exhausted submission retries and notify staff."
    final class SubmissionFailed implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepDecision execute(Context c,Application a) { application.set(c,a); status.set(c,"submission failed"); Services.notifyStaff(c.getFlowId(),"submission failed"); return StepDecision.gracefulComplete("submission failed"); }
    }
    // dex:group group-id:expiry group-label:"Expiry"
    // dex:explanation text:"Withdraw the case and notify the traveler at the overall deadline."
    final class Expire implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepDecision execute(Context c,Void v) { status.set(c,"expired"); Services.withdraw(c.getFlowId(),caseNumber.get(c)); Services.notifyTraveler(c.getFlowId(),"expired"); return StepDecision.gracefulComplete("expired"); }
    }
}
