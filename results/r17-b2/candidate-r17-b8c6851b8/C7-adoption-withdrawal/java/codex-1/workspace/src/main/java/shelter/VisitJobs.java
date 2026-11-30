package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;
import java.util.Objects;
import java.util.function.Supplier;

final class VisitJobs {
    record ClaimedVisit(String visitNumber, String runId) {}
    record VisitView(String runId, FlowStatus runStatus, HomeVisitFlow.Snapshot visit) {}
    record Observation(boolean running, HomeVisitFlow.Phase phase) {}

    private final HomeVisitFlow flow;
    private final Supplier<Client> client;

    VisitJobs(HomeVisitFlow flow, Supplier<Client> client) {
        this.flow = flow;
        this.client = client;
    }

    ClaimedVisit startOrClaim(HomeVisitFlow.Visit visit) {
        String number = visit.visitNumber();
        // Initial starts can never reopen an existing number. Only the explicit retry does that.
        try {
            String runId = start(new HomeVisitFlow.Job(visit, null, null),
                    "initial-home-visit", IdReusePolicy.DISALLOW);
            HomeVisitFlow.Snapshot snapshot = read(number, runId);
            if (!visit.equals(snapshot.job().visit())) {
                throw new Conflict("Visit number belongs to a different request");
            }
            return new ClaimedVisit(number, runId);
        } catch (FlowAlreadyStartedException conflict) {
            return findOriginal(visit);
        }
    }

    ClaimedVisit findOriginal(HomeVisitFlow.Visit visit) {
        String number = visit.visitNumber();
        VisitView latest = latest(number);
        String original = latest.visit().job().originalRunId();
        String runId = original == null ? latest.runId() : original;
        if (!visit.equals(read(number, runId).job().visit())) {
            throw new Conflict("Visit number belongs to a different request");
        }
        return new ClaimedVisit(number, runId);
    }

    VisitView latest(String number) {
        FlowInfo info = client.get().describeFlow(flowId(number));
        return new VisitView(info.getRunId(), info.getStatus(), read(number, info.getRunId()));
    }

    String retry(String number, String previousRunId) {
        VisitView latest = latest(number);
        HomeVisitFlow.Job old = latest.visit().job();
        if (Objects.equals(previousRunId, old.previousRunId())) {
            return latest.runId();
        }
        if (!latest.runId().equals(previousRunId) || latest.runStatus() == FlowStatus.RUNNING) {
            throw new Conflict("Retry requires the latest closed visit run");
        }
        String original = old.originalRunId() == null ? latest.runId() : old.originalRunId();
        HomeVisitFlow.Job retry = new HomeVisitFlow.Job(old.visit(), previousRunId, original);
        return start(retry, "retry-" + previousRunId, IdReusePolicy.ALLOW_IF_NOT_RUNNING);
    }

    HomeVisitFlow.Phase stop(ClaimedVisit visit) {
        HomeVisitFlow stub = stub(visit.visitNumber(), visit.runId());
        try {
            return client.get().invokeRPC(stub::stopVisit);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return read(visit.visitNumber(), visit.runId()).phase();
        }
    }

    Observation observe(ClaimedVisit visit) {
        try {
            // The released Java SDK describes the latest run only. A successor can start
            // only after this run closes. Read the business outcome through a pinned RPC.
            FlowInfo latest = client.get().describeFlow(flowId(visit.visitNumber()));
            if (latest.getRunId().equals(visit.runId()) && latest.getStatus() == FlowStatus.RUNNING) {
                return new Observation(true, null);
            }
            return new Observation(false, read(visit.visitNumber(), visit.runId()).phase());
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
            return new Observation(false, null);
        }
    }

    private String start(HomeVisitFlow.Job job, String requestId, IdReusePolicy policy) {
        return client.get().startFlow(flow, flowId(job.visit().visitNumber()), job.visit(),
                StartFlowOptions.newBuilder()
                        .idReusePolicy(policy)
                        .requestId(requestId)
                        .ignoreAlreadyStarted(true)
                        .timeout(Duration.ofDays(21))
                        .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                        .timeoutHandlerOptions(flow.timeoutOptions())
                        .addAttribute(flow.job, job)
                        .addAttribute(flow.phase, HomeVisitFlow.Phase.BOOKING)
                        .build());
    }

    private HomeVisitFlow.Snapshot read(String number, String runId) {
        return client.get().invokeRPC(stub(number, runId)::readVisit);
    }

    private HomeVisitFlow stub(String number, String runId) {
        return client.get().newRpcStub(HomeVisitFlow.class, flowId(number), runId);
    }

    static String flowId(String number) {
        return "visit-" + number;
    }

    static final class Conflict extends RuntimeException {
        Conflict(String message) { super(message); }
    }
}
