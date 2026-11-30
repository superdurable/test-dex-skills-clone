package shelter.adoption;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import shelter.adoption.Dtos.*;

/**
 * The service boundary. Chooses Flow IDs, starts Flows, calls RPCs and reads state.
 * It decides nothing: statuses and rules live in the Flows.
 */
public class AdoptionController {
    private final DexRuntime dex;

    public AdoptionController(DexRuntime dex) {
        this.dex = dex;
    }

    /** Start an application. Safe to repeat for the same application number. */
    public void submitApplication(ApplicationRequest request) {
        require(request.applicationNumber(), "applicationNumber");
        require(request.applicant(), "applicant");
        require(request.animal(), "animal");
        dex.client.startFlow(dex.applicationFlow, request.applicationNumber(), request,
                StartFlowOptions.newBuilder()
                        .requestId("submit:" + request.applicationNumber())
                        .ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW)
                        .build());
    }

    /** Applicant withdraws. Returns NO_CHANGE once the counselor decided or the application is closed. */
    public ActionResult withdraw(String applicationNumber, String reason) {
        return callApplication(applicationNumber, stub -> dex.client.invokeRPC(stub::withdrawApplication, reason));
    }

    /** Counselor approves or declines. */
    public ActionResult decide(String applicationNumber, CounselorDecision decision) {
        return callApplication(applicationNumber, stub -> dex.client.invokeRPC(stub::decideApplication, decision));
    }

    /** Staff view: state at any time, and after a withdrawal the stopped visit number. */
    public ApplicationView getApplication(String applicationNumber) {
        AdoptionApplicationFlow f = dex.applicationFlow;
        AttributeValues v = dex.client.getAttributes(applicationNumber, f.status, f.applicationRequest, f.visitNumber,
                f.visitOutcome, f.stoppedVisitNumber, f.closingReason, f.counselor);
        ApplicationRequest r = v.get(f.applicationRequest).orElse(null);
        return new ApplicationView(applicationNumber, r == null ? null : r.applicant(),
                r == null ? null : r.animal(), v.get(f.status).orElse("STARTING"),
                v.get(f.visitNumber).orElse(null), v.get(f.visitOutcome).orElse(null),
                v.get(f.stoppedVisitNumber).orElse(null), v.get(f.closingReason).orElse(null),
                v.get(f.counselor).orElse(null));
    }

    /** Start a home visit directly (partner shelters). Same ID, request ID and 21 day limit as application visits. */
    public void startVisit(VisitRequest request) {
        require(request.visitNumber(), "visitNumber");
        dex.homeVisitFlow.startVisit(dex.client, request);
    }

    /** Visit team stops a visit by its number. A visit that is not running counts as already stopped. */
    public void stopVisit(String visitNumber) {
        try {
            dex.client.stopFlow(visitNumber, new StopFlowOptions(StopType.CANCEL, "stopped by visit team"));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException | FlowNotFoundException ignored) {
            // already ended or being stopped
        }
    }

    public VisitView getVisit(String visitNumber) {
        HomeVisitFlow f = dex.homeVisitFlow;
        FlowInfo info = dex.client.describeFlow(visitNumber);
        AttributeValues v = dex.client.getAttributes(visitNumber, f.visitRequest, f.visitOutcome);
        VisitRequest r = v.get(f.visitRequest).orElse(null);
        String outcome = v.get(f.visitOutcome).orElse(null);
        String state = info.getStatus() == FlowStatus.RUNNING ? "IN_PROGRESS"
                : outcome != null ? "ENDED" : "STOPPED";
        return new VisitView(visitNumber, r == null ? null : r.applicationNumber(), state, outcome);
    }

    private interface RpcCall { ActionResult call(AdoptionApplicationFlow stub); }

    private ActionResult callApplication(String applicationNumber, RpcCall call) {
        AdoptionApplicationFlow stub = dex.client.newRpcStub(AdoptionApplicationFlow.class, applicationNumber);
        try {
            for (int attempt = 0; ; attempt++) {
                try {
                    return call.call(stub);
                } catch (RpcLockConflictException conflict) {
                    if (attempt >= 5) throw conflict;
                    Thread.sleep(50L << attempt); // the RPCs are idempotent; retry with backoff
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // Closed: the decision is already final, so nothing changes. Report the final status.
            return new ActionResult("NO_CHANGE", getApplication(applicationNumber).status());
        }
    }

    private static void require(String v, String name) {
        if (v == null || v.isBlank()) throw new IllegalArgumentException(name + " is required");
    }
}
