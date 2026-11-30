package visa;

import io.superdurable.dex.*;
import java.time.Duration;

/** One durable application. External systems in this example are fixed stubs. */
public class VisaApplication implements Flow<VisaApplication.Application> {
    public record Application(String applicationNumber, String traveler, String[] documents) {}
    public record Observation(String status) {}
    public record Pickup(String slot) {}

    public final Attribute<Application> application = Attribute.define("application", Application.class);
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Channel<Pickup> pickups = Channel.define("pickups", Pickup.class);
    public final Stream<String> checkChanges = Stream.define("check-changes", String.class, 1048576);

    private final Initialize initialize = new Initialize();
    private final Submit submit = new Submit();
    private final SubmissionFailed submissionFailed = new SubmissionFailed();
    private final PollCheck pollCheck = new PollCheck();
    private final CheckDeadline checkDeadline = new CheckDeadline();
    private final AwaitPickup awaitPickup = new AwaitPickup();
    private Client client;

    public void setClient(Client client) { this.client = client; }
    @Override public StepList<Application> getSteps() {
        return StepList.startStep(initialize).otherSteps(submit, submissionFailed, pollCheck, checkDeadline, awaitPickup);
    }
    @Override public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(application, status, checkStatus, caseNumber, pickupSlot, pickups, checkChanges);
    }

    @RPC(lockAttributes = {"status"})
    public void choosePickup(Context context, Pickup pickup) {
        if (!"awaiting pickup".equals(status.get(context))) throw new IllegalStateException("Pickup is not available");
        if (pickup == null || pickup.slot() == null || pickup.slot().isBlank()) throw new IllegalArgumentException("slot is required");
        status.set(context, "pickup selected");
        pickups.publish(context, pickup);
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record the application before contacting the portal."
    final class Initialize implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepDecision execute(Context c, Application input) {
            application.set(c, input); status.set(c, "submitting");
            return StepDecision.goTo(Submit.class, input);
        }
    }
    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application with a stable reference."
    final class Submit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(10))
            .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
            .onExecuteFailureProceedTo(SubmissionFailed.class).build(); }
        public StepDecision execute(Context c, Application input) {
            String number = FixedServices.submit(c.getFlowId(), input);
            caseNumber.set(c, number); status.set(c, "checking");
            return StepDecision.goToMany(StepMovement.of(PollCheck.class, number), StepMovement.of(CheckDeadline.class, number));
        }
    }
    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record and report submission failure."
    final class SubmissionFailed implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepDecision execute(Context c, Application input) {
            application.set(c, input); status.set(c, "submission failed");
            FixedServices.notifyStaff(c.getFlowId() + ":submission-failed");
            return StepDecision.forceComplete("submission failed");
        }
    }
    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Look up the security check until it finishes."
    final class PollCheck implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().heartbeatTimeout(Duration.ofMinutes(1))
            .executeMethodTimeout(Duration.ofDays(14)).executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).totalDuration(Duration.ofDays(14)).build()).build(); }
        public StepDecision execute(Context c, String number) {
            String previous = c.getLastHeartbeatValue(String.class);
            while (!c.isCancellationRequested()) {
                String observed = FixedServices.lookup(number);
                if (!observed.equals(previous)) {
                    VisaApplication stub = client.newRpcStub(VisaApplication.class, c.getFlowId());
                    client.invokeRPC(stub::recordCheckObservation, new Observation(observed));
                    checkChanges.write(c, observed);
                    previous = observed;
                }
                c.recordHeartbeat(previous);
                if ("approved".equals(observed)) return StepDecision.goTo(AwaitPickup.class, (Void)null).withCancelingSteps(CheckDeadline.class);
                if ("refused".equals(observed)) return StepDecision.forceComplete("refused");
                try { Thread.sleep(30000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return StepDecision.deadEnd(); }
            }
            return StepDecision.deadEnd();
        }
    }
    @RPC(lockAttributes = {"status", "check-status"})
    public void recordCheckObservation(Context c, Observation observation) {
        String current = status.get(c);
        if (!"checking".equals(current) && !"check overdue".equals(current)) return;
        checkStatus.set(c, observation.status());
        if ("approved".equals(observation.status())) status.set(c, "awaiting pickup");
        if ("refused".equals(observation.status())) status.set(c, "refused");
    }
    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Escalate a check that has not finished within three days."
    final class CheckDeadline implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public Wait waitFor(Context c, String input) { return Wait.until(Timer.byDuration(Duration.ofDays(3), "check-deadline")); }
        public StepOptions getStepOptions() { return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build(); }
        public StepDecision execute(Context c, String input) {
            if ("checking".equals(status.get(c))) {
                status.set(c, "check overdue"); FixedServices.notifyStaff(c.getFlowId() + ":check-overdue");
            }
            return StepDecision.deadEnd();
        }
    }
    // dex:group group-id:pickup group-label:"Pickup"
    // dex:explanation text:"Record the traveler's chosen passport pickup slot."
    final class AwaitPickup implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public Wait waitFor(Context c, Void input) { return Wait.until(pickups.forOne()); }
        public StepDecision execute(Context c, Void input) {
            Pickup selected = pickups.getConditionResults(c).get(0);
            pickupSlot.set(c, selected.slot()); status.set(c, "completed");
            return StepDecision.forceComplete("completed");
        }
    }
    @Override public StepDecision handleTimeout(Context c) {
        status.set(c, "expired");
        FixedServices.withdraw(c.getFlowId(), caseNumber.get(c));
        FixedServices.notifyTraveler(c.getFlowId() + ":expired");
        return StepDecision.forceComplete("expired");
    }
}
