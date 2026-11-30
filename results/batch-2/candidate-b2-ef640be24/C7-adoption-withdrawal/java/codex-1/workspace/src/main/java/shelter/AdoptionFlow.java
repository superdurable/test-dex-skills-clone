package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.time.Duration;
import java.util.function.Supplier;

public class AdoptionFlow implements Flow<AdoptionFlow.Request> {
    public record Request(String applicationNumber, String applicant, String animal, String visitNumber) {}
    public final Attribute<Request> application = Attribute.define("application", Request.class);
    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> stoppedVisit = Attribute.define("stopped-visit", String.class);
    public final Channel<String> withdrawals = Channel.define("withdrawals", String.class);
    public final Channel<String> visits = Channel.define("visit-results", String.class);
    public final Channel<String> decisions = Channel.define("counselor-decisions", String.class);
    private final Supplier<Client> client;
    private final HomeVisitFlow homeVisit;
    private final StartVisit startVisit = new StartVisit();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final AwaitCounselor awaitCounselor = new AwaitCounselor();
    private final Withdraw withdraw = new Withdraw();
    public AdoptionFlow(Supplier<Client> client, HomeVisitFlow homeVisit) { this.client = client; this.homeVisit = homeVisit; }
    @Override public StepList<Request> getSteps() { return StepList.startStep(startVisit).otherSteps(awaitVisit, awaitCounselor, withdraw); }
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(application, status, stoppedVisit, withdrawals, visits, decisions); }
    @RPC public void withdrawApplication(Context c) { withdrawals.publish(c, "withdraw"); }
    @RPC public void recordVisitResult(Context c, String result) { visits.publish(c, result); }
    @RPC public void decideApplication(Context c, String decision) {
        if (!"approve".equals(decision) && !"decline".equals(decision)) throw new IllegalArgumentException("decision must be approve or decline");
        decisions.publish(c, decision);
    }
    // dex:group group-id:application group-label:"Application"
    // dex:explanation text:"Start the independent home visit using its stable visit number."
    final class StartVisit implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) {
            application.set(c, r); status.set(c, "home visit");
            client.get().startFlow(homeVisit, Controller.visitId(r.visitNumber()), new HomeVisitFlow.Request(r.visitNumber(), r.applicant(), r.animal(), c.getFlowId()), Controller.visitOptions(r.visitNumber()));
            return StepDecision.goTo(AwaitVisit.class, r);
        }
    }
    // dex:group group-id:application group-label:"Application"
    // dex:explanation text:"Wait for withdrawal, a visit result, or the visit deadline."
    final class AwaitVisit implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public Wait waitFor(Context c, Request r) { return Wait.anyOf(withdrawals.forOne(), visits.forOne(), Timer.byDuration(Duration.ofDays(21))); }
        public StepDecision execute(Context c, Request r) {
            if (!withdrawals.getConditionResults(c).isEmpty()) return StepDecision.goTo(Withdraw.class, r);
            if (c.hasTimerFired() || "fail".equals(visits.getConditionResults(c).get(0))) {
                status.set(c, "declined");
                return StepDecision.forceCompleteIfChannelsEmpty("declined", StepMovement.of(Withdraw.class, r), withdrawals);
            }
            status.set(c, "awaiting counselor"); return StepDecision.goTo(AwaitCounselor.class, r);
        }
    }
    // dex:group group-id:application group-label:"Application"
    // dex:explanation text:"Wait for the counselor or a withdrawal."
    final class AwaitCounselor implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public Wait waitFor(Context c, Request r) { return Wait.anyOf(withdrawals.forOne(), decisions.forOne()); }
        public StepDecision execute(Context c, Request r) {
            if (!withdrawals.getConditionResults(c).isEmpty()) return StepDecision.goTo(Withdraw.class, r);
            String outcome = "approve".equals(decisions.getConditionResults(c).get(0)) ? "approved" : "declined";
            status.set(c, outcome);
            return StepDecision.forceCompleteIfChannelsEmpty(outcome, StepMovement.of(Withdraw.class, r), withdrawals);
        }
    }
    // dex:group group-id:application group-label:"Application"
    // dex:explanation text:"Stop the independently tracked visit and close as withdrawn."
    final class Withdraw implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context c, Request r) {
            try { client.get().stopFlow(Controller.visitId(r.visitNumber())); stoppedVisit.set(c, r.visitNumber()); }
            catch (FlowNotActiveOrNotFoundException alreadyFinished) { /* visit already ended */ }
            status.set(c, "withdrawn"); return StepDecision.forceComplete("withdrawn");
        }
    }
}
