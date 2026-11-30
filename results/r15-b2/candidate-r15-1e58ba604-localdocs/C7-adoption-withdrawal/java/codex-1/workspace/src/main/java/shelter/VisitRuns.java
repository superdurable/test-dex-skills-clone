package shelter;

import io.superdurable.dex.Client;
import io.superdurable.dex.FlowInfo;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.util.function.Supplier;

final class VisitRuns {
    record Claim(String visitNumber, String runId) {}
    record Observation(boolean running, HomeVisitFlow.State outcome) {}

    private final HomeVisitFlow flow;
    private final Supplier<Client> client;

    VisitRuns(HomeVisitFlow flow, Supplier<Client> client) {
        this.flow = flow;
        this.client = client;
    }

    static String id(String visitNumber) {
        return "home-visit-" + visitNumber;
    }

    Claim start(HomeVisitFlow.Visit visit, String requestId, IdReusePolicy reuse) {
        String runId = client.get().startFlow(flow, id(visit.visitNumber()), visit,
                flow.startOptions(visit, requestId, reuse));
        return new Claim(visit.visitNumber(), runId);
    }

    Claim startOrClaim(HomeVisitFlow.Visit visit, String requestId) {
        try {
            return start(visit, requestId, IdReusePolicy.DISALLOW);
        } catch (FlowAlreadyStartedException occupied) {
            Claim existing = latest(visit.visitNumber());
            return visit.equals(snapshot(existing).visit()) ? existing : null;
        }
    }

    Claim latest(String number) {
        FlowInfo current = client.get().describeFlow(id(number));
        return new Claim(number, current.getRunId());
    }

    HomeVisitFlow.Snapshot snapshot(Claim claim) {
        HomeVisitFlow stub = stub(claim);
        return client.get().invokeRPC(stub::readVisit);
    }

    HomeVisitFlow.State requestStop(Claim claim) {
        try {
            HomeVisitFlow stub = stub(claim);
            return client.get().invokeRPC(stub::stopVisit);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException alreadyClosed) {
            return snapshot(claim).state();
        }
    }

    Observation observe(Claim claim) {
        try {
            FlowInfo latest = client.get().describeFlow(id(claim.visitNumber()));
            if (latest.getRunId().equals(claim.runId()) && latest.getStatus() == FlowStatus.RUNNING) {
                return new Observation(true, null);
            }
            // Reuse is allowed only after closure. A replacement proves the claimed run ended.
            return new Observation(false, snapshot(claim).state());
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
            return new Observation(false, null);
        }
    }

    private HomeVisitFlow stub(Claim claim) {
        return client.get().newRpcStub(HomeVisitFlow.class, id(claim.visitNumber()), claim.runId());
    }
}
