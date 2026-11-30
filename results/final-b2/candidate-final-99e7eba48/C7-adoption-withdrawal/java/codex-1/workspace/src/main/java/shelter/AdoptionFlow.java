package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.function.Supplier;

public class AdoptionFlow implements Flow<AdoptionFlow.Application> {
    public record Application(String number, String applicant, String animal, String visitNumber) {}
    public record VisitResult(String visitNumber, boolean passed) {}
    public static final Attribute<Application> application = Attribute.define("application", Application.class);
    public static final Attribute<String> state = Attribute.define("state", String.class);
    public static final Attribute<String> stoppedVisit = Attribute.define("stoppedVisit", String.class);
    public static final Channel<String> withdrawal = Channel.define("withdrawal", String.class);
    public static final Channel<VisitResult> visitResult = Channel.define("visitResult", VisitResult.class);
    public static final Channel<Boolean> decision = Channel.define("decision", Boolean.class);
    private final Supplier<Client> client;
    private final Supplier<HomeVisitFlow> visitFlow;
    private final OpenVisit openVisit = new OpenVisit();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final AwaitCounselor awaitCounselor = new AwaitCounselor();
    public AdoptionFlow(Supplier<Client> client, Supplier<HomeVisitFlow> visitFlow) { this.client = client; this.visitFlow = visitFlow; }
    public StepList<Application> getSteps() { return StepList.startStep(openVisit).otherSteps(awaitVisit, awaitCounselor); }
    public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(application,state,stoppedVisit,withdrawal,visitResult,decision); }
    @RPC public void withdrawApplication(Context c, String reason) { withdrawal.publish(c, reason); }
    @RPC public void reportVisit(Context c, VisitResult result) {
        Application a = application.get(c);
        if (a == null || !a.visitNumber().equals(result.visitNumber())) throw new IllegalArgumentException("incorrect visit number");
        visitResult.publish(c, result);
    }
    @RPC public void decideApplication(Context c, Boolean approved) { if (approved == null) throw new IllegalArgumentException("decision required"); if (!"COUNSELOR_PENDING".equals(state.get(c))) throw new IllegalStateException("counselor decision is not available"); decision.publish(c, approved); }
    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Create the independently tracked visit."
    final class OpenVisit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepDecision execute(Context c, Application a) {
            application.set(c,a); state.set(c,"VISIT_PENDING");
            HomeVisitFlow.Visit input = new HomeVisitFlow.Visit(a.visitNumber(), c.getFlowId());
            client.get().startFlow(visitFlow.get(), Ids.visit(a.visitNumber()), input, Ids.options(input));
            return StepDecision.goTo(AwaitVisit.class,a);
        }
    }
    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait for the visit or a withdrawal."
    final class AwaitVisit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public Wait waitFor(Context c, Application a) { return Wait.anyOf(withdrawal.forOne(),visitResult.forOne()); }
        public StepDecision execute(Context c, Application a) {
            if (!withdrawal.getConditionResults(c).isEmpty()) {
                try { client.get().stopFlow(Ids.visit(a.visitNumber()), new StopFlowOptions(StopType.CANCEL,"application withdrawn")); }
                catch (FlowNotFoundException | FlowNotActiveOrNotFoundException | FlowClosingException alreadyStopped) { }
                stoppedVisit.set(c,a.visitNumber()); state.set(c,"WITHDRAWN"); return StepDecision.gracefulComplete("WITHDRAWN");
            }
            if (!visitResult.getConditionResults(c).get(0).passed()) { state.set(c,"DECLINED"); return StepDecision.gracefulComplete("DECLINED"); }
            state.set(c,"COUNSELOR_PENDING"); return StepDecision.goTo(AwaitCounselor.class,a);
        }
    }
    // dex:group group-id:decision group-label:"Counselor decision"
    // dex:explanation text:"Apply the counselor decision or a withdrawal."
    final class AwaitCounselor implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public Wait waitFor(Context c, Application a) { return Wait.anyOf(withdrawal.forOne(),decision.forOne()); }
        public StepDecision execute(Context c, Application a) {
            if (!withdrawal.getConditionResults(c).isEmpty()) { state.set(c,"WITHDRAWN"); return StepDecision.gracefulComplete("WITHDRAWN"); }
            String outcome = decision.getConditionResults(c).get(0) ? "APPROVED" : "DECLINED";
            state.set(c,outcome); return StepDecision.gracefulComplete(outcome);
        }
    }
}
