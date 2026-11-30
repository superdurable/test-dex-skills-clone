package shelter;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.function.Supplier;

public class HomeVisitFlow implements Flow<HomeVisitFlow.Visit> {
    public record Visit(String number, String applicationFlowId) {}
    public static final Attribute<Visit> visit = Attribute.define("visit", Visit.class);
    public static final Attribute<String> state = Attribute.define("state", String.class);
    public static final Channel<String> check = Channel.define("check", String.class);
    private final Supplier<Client> client;
    private final RegisterVisit register = new RegisterVisit();
    private final AwaitVisitResult await = new AwaitVisitResult();
    public HomeVisitFlow(Supplier<Client> client) { this.client = client; }
    public StepList<Visit> getSteps() { return StepList.startStep(register).otherSteps(await); }
    public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(visit,state,check); }
    @RPC public void checkVisit(Context c, String request) { check.publish(c, request); }
    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Record the visit details."
    final class RegisterVisit implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }
        public StepDecision execute(Context c, Visit v) { visit.set(c,v); state.set(c,"PENDING"); return StepDecision.goTo(AwaitVisitResult.class,v); }
    }
    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Ask the visit service or expire the visit after 21 days."
    final class AwaitVisitResult implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }
        public Wait waitFor(Context c, Visit v) { return Wait.anyOf(check.forOne(),Timer.byDuration(Duration.ofDays(21))); }
        public StepDecision execute(Context c, Visit v) {
            boolean passed = !c.hasTimerFired() && visitService(v);
            state.set(c,passed ? "PASSED" : "FAILED");
            if (v.applicationFlowId() != null && !v.applicationFlowId().isBlank()) {
                try { client.get().invokeRPC(client.get().newRpcStub(AdoptionFlow.class,v.applicationFlowId())::reportVisit,new AdoptionFlow.VisitResult(v.number(),passed)); }
                catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) { }
            }
            return StepDecision.gracefulComplete(passed ? "PASSED" : "FAILED");
        }
    }
    private static boolean visitService(Visit v) { return !v.number().startsWith("FAIL-"); }
}
