package shelter;

import io.superdurable.dex.*;
import java.time.Duration;

/** Minimal Java boundary; the host supplies the connected Client and registered Flows. */
public final class Controller {
    private final Client client;
    private final AdoptionFlow adoption;
    private final HomeVisitFlow visit;
    public Controller(Client client, AdoptionFlow adoption, HomeVisitFlow visit) { this.client = client; this.adoption = adoption; this.visit = visit; }
    public static String applicationId(String n) { return "application-" + n; }
    public static String visitId(String n) { return "visit-" + n; }
    public static StartFlowOptions visitOptions(String n) { return StartFlowOptions.newBuilder().requestId("visit-start-" + n).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).timeout(Duration.ofDays(21)).build(); }
    public String startApplication(AdoptionFlow.Request r) {
        return client.startFlow(adoption, applicationId(r.applicationNumber()), r, StartFlowOptions.newBuilder().requestId("application-start-" + r.applicationNumber()).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).build());
    }
    public String startVisit(HomeVisitFlow.Request r) { return client.startFlow(visit, visitId(r.visitNumber()), r, visitOptions(r.visitNumber())); }
    public void withdraw(String applicationNumber) { AdoptionFlow stub = client.newRpcStub(AdoptionFlow.class, applicationId(applicationNumber)); client.invokeRPC(stub::withdrawApplication); }
    public void decide(String applicationNumber, String decision) { AdoptionFlow stub = client.newRpcStub(AdoptionFlow.class, applicationId(applicationNumber)); client.invokeRPC(stub::decideApplication, decision); }
    public AttributeValues readApplication(String applicationNumber) { return client.getAttributes(applicationId(applicationNumber), adoption.application, adoption.status, adoption.stoppedVisit); }
    public AttributeValues readVisit(String visitNumber) { return client.getAttributes(visitId(visitNumber), visit.result); }
    public void stopVisit(String visitNumber) { client.stopFlow(visitId(visitNumber)); }
}
