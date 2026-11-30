package shelter;

import io.superdurable.dex.*;
import java.util.function.Supplier;

/** Independently addressable home visit. */
public class HomeVisitFlow implements Flow<HomeVisitFlow.Request> {
    public record Request(String visitNumber, String applicant, String animal, String applicationFlowId) {}
    public final Attribute<String> result = Attribute.define("visit-result", String.class);
    private final Supplier<Client> client;
    private final PerformVisit performVisit = new PerformVisit();
    public HomeVisitFlow(Supplier<Client> client) { this.client = client; }
    @Override public StepList<Request> getSteps() { return StepList.startStep(performVisit); }
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(result); }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Ask the visit service for a result and notify the application when present."
    final class PerformVisit implements Step<Request> {
        public Class<Request> getInputType() { return Request.class; }
        public StepDecision execute(Context context, Request request) {
            String outcome = visitService(request.visitNumber());
            result.set(context, outcome);
            if (request.applicationFlowId() != null) {
                AdoptionFlow stub = client.get().newRpcStub(AdoptionFlow.class, request.applicationFlowId());
                client.get().invokeRPC(stub::recordVisitResult, outcome);
            }
            return StepDecision.gracefulComplete(outcome);
        }
    }
    private String visitService(String visitNumber) { return "pass"; }
}
