package shelter;

import io.superdurable.dex.Client;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.util.function.Supplier;

final class VisitJobs {
    private final Supplier<Client> client;
    private final HomeVisitFlow flow;

    VisitJobs(Supplier<Client> client, HomeVisitFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    static String id(String number) {
        return "visit-" + number;
    }

    String start(HomeVisitFlow.Visit visit, String requestId, boolean retry) {
        return client.get().startFlow(flow, id(visit.visitNumber()), visit, flow.options(visit, requestId, retry));
    }

    HomeVisitFlow.State read(String visitNumber, String runId) {
        Client dex = client.get();
        String flowId = id(visitNumber);
        HomeVisitFlow.State latest = flow.readPublishedVisit(dex, flowId, runId);
        if (latest != null) return latest;
        HomeVisitFlow stub = dex.newRpcStub(HomeVisitFlow.class, flowId, runId);
        return dex.invokeRPC(stub::readVisit);
    }

    HomeVisitFlow.Stage stop(String visitNumber, String runId) {
        Client dex = client.get();
        HomeVisitFlow stub = dex.newRpcStub(HomeVisitFlow.class, id(visitNumber), runId);
        try {
            return dex.invokeRPC(stub::stopVisit);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            HomeVisitFlow.Stage stage = dex.invokeRPC(stub::readVisit).status();
            if (stage.finished()) return stage;
            throw closed;
        }
    }
}
