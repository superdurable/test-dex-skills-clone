package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;

/**
 * One adoption application. Flow ID = "application-" + application number. It starts the home visit job
 * (a top-level Flow with its own visit number), waits for its result, waits for the counselor, and lets the
 * applicant withdraw until the counselor has decided. Withdrawal outranks a visit result or a decision that
 * was not yet applied: every deciding Step and the withdraw RPC share one lock and check the same status.
 */
public class AdoptionApplicationFlow implements Flow<AdoptionApplicationFlow.ApplicationRequest> {
    public record ApplicationRequest(String applicationNumber, String applicant, String animal) {}
    public record VisitReport(String visitNumber, String outcome) {}
    public record DecisionInput(String decision) {}
    public record DecisionResult(boolean accepted, String status, String reason) {}
    public record WithdrawResult(boolean applied, String status, String stoppedVisitNumber) {}

    public static final String PENDING_VISIT = "HOME_VISIT_PENDING";
    public static final String AWAITING_DECISION = "AWAITING_COUNSELOR_DECISION";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    public static String flowId(String applicationNumber) { return "application-" + applicationNumber; }
    public static String visitNumberFor(String applicationNumber) { return "visit-" + applicationNumber; }

    public final Attribute<String> status = Attribute.define("application-status", String.class);
    public final Attribute<String> applicationNumber = Attribute.define("application-number", String.class);
    public final Attribute<String> applicant = Attribute.define("applicant", String.class);
    public final Attribute<String> animal = Attribute.define("animal", String.class);
    public final Attribute<String> visitNumber = Attribute.define("visit-number", String.class);
    public final Attribute<String> visitRunId = Attribute.define("visit-run-id", String.class);
    public final Attribute<String> visitOutcome = Attribute.define("visit-outcome", String.class);
    public final Attribute<String> pendingDecision = Attribute.define("pending-decision", String.class);
    public final Attribute<String> reason = Attribute.define("reason", String.class);
    /** Set when a withdrawal stops a visit that was still going: the visit number that was stopped. */
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);
    /** Set once the stop of that visit is confirmed (service cancelled and visit job stopped). */
    public final Attribute<Boolean> visitStopConfirmed = Attribute.define("visit-stop-confirmed", Boolean.class);
    /** Never written: the lock that orders the withdraw RPC, the decide RPC and the deciding Steps. */
    public final Attribute<Long> closureLock = Attribute.define("closure-lock", Long.class);

    public final Channel<String> withdrawals = Channel.define("withdrawals", String.class);
    public final Channel<VisitReport> visitReports = Channel.define("visit-reports", VisitReport.class);
    public final Channel<String> decisions = Channel.define("decisions", String.class);

    private final VisitService visits;
    private final ClientRef clientRef;
    private final HomeVisitFlow homeVisitFlow;
    private final Duration visitLimit;
    private final Duration reconcileInterval;

    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final ReconcileVisit reconcileVisit = new ReconcileVisit();
    private final RecordVisitOutcome recordVisitOutcome = new RecordVisitOutcome();
    private final AwaitDecision awaitDecision = new AwaitDecision();
    private final WithdrawApplication withdrawApplication = new WithdrawApplication();

    public AdoptionApplicationFlow(VisitService visits, ClientRef clientRef, HomeVisitFlow homeVisitFlow,
                                   Duration visitLimit, Duration reconcileInterval) {
        this.visits = visits;
        this.clientRef = clientRef;
        this.homeVisitFlow = homeVisitFlow;
        this.visitLimit = visitLimit;
        this.reconcileInterval = reconcileInterval;
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(startHomeVisit)
                .otherSteps(awaitVisit, reconcileVisit, recordVisitOutcome, awaitDecision, withdrawApplication);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, applicationNumber, applicant, animal, visitNumber, visitRunId,
                visitOutcome, pendingDecision, reason, stoppedVisitNumber, visitStopConfirmed, closureLock,
                withdrawals, visitReports, decisions);
    }

    public StartFlowOptions startOptions(ApplicationRequest request, String requestId) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .addAttribute(status, PENDING_VISIT)
                .addAttribute(applicationNumber, request.applicationNumber())
                .addAttribute(applicant, request.applicant())
                .addAttribute(animal, request.animal())
                .addAttribute(visitNumber, visitNumberFor(request.applicationNumber()))
                .build();
    }

    // ---- RPCs -------------------------------------------------------------------------------------------

    /** Called by the home visit job when it ends; the fast path to learn the result. */
    @RPC
    public void visitFinished(Context context, VisitReport report) {
        if (report.visitNumber().equals(visitNumber.get(context))) {
            visitReports.publish(context, report);
        }
    }

    /** Counselor decision. Accepted only while the visit has passed and nothing was withdrawn or decided. */
    @RPC(lockAttributes = {"closure-lock"})
    public RPCResult<DecisionResult> decide(Context context, DecisionInput input) {
        String current = status.get(context);
        String d = input.decision() == null ? "" : input.decision().trim().toUpperCase();
        if (!d.equals("APPROVE") && !d.equals("DECLINE") && !d.equals(APPROVED) && !d.equals(DECLINED)) {
            return RPCResult.of(new DecisionResult(false, current, "decision must be approve or decline"));
        }
        if (!AWAITING_DECISION.equals(current)) {
            return RPCResult.of(new DecisionResult(false, current, "application is not awaiting a decision"));
        }
        if (pendingDecision.get(context) != null) {
            return RPCResult.of(new DecisionResult(false, current, "a decision was already given"));
        }
        String normalized = d.startsWith("APPROVE") ? APPROVED : DECLINED;
        pendingDecision.set(context, normalized);
        decisions.publish(context, normalized);
        return RPCResult.of(new DecisionResult(true, current, null));
    }

    /** Applicant withdrawal. Applies until the counselor's decision has been applied; later it changes nothing. */
    @RPC(lockAttributes = {"closure-lock"})
    public RPCResult<WithdrawResult> withdraw(Context context) {
        String current = status.get(context);
        if (APPROVED.equals(current) || DECLINED.equals(current) || WITHDRAWN.equals(current)) {
            return RPCResult.of(new WithdrawResult(false, current, stoppedVisitNumber.get(context)));
        }
        String stopped = null;
        if (visitOutcome.get(context) == null) { // the home visit is still going
            stopped = visitNumber.get(context);
            stoppedVisitNumber.set(context, stopped);
        }
        status.set(context, WITHDRAWN);
        reason.set(context, "withdrawn by applicant");
        withdrawals.publish(context, "withdrawn");
        return RPCResult.of(new WithdrawResult(true, WITHDRAWN, stopped));
    }

    // ---- Steps ------------------------------------------------------------------------------------------

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Start the home visit job for this application under its own visit number."
    final class StartHomeVisit implements Step<ApplicationRequest> {
        @Override public Class<ApplicationRequest> getInputType() { return ApplicationRequest.class; }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            Client client = clientRef.get();
            String visit = visitNumberFor(request.applicationNumber());
            HomeVisitFlow.VisitRequest visitRequest = new HomeVisitFlow.VisitRequest(
                    request.applicationNumber(), request.applicant(), request.animal(), request.applicationNumber());
            String runId;
            try {
                runId = homeVisitFlow.start(client, visit, visitRequest,
                        "application-visit:" + request.applicationNumber(), visitLimit);
            } catch (FlowAlreadyStartedException taken) {
                // Someone else started this visit number. Claim it only if it is for this application.
                String owner = client.getAttributes(visit, homeVisitFlow.applicationNumber)
                        .get(homeVisitFlow.applicationNumber).orElse(null);
                if (!request.applicationNumber().equals(owner)) {
                    status.set(context, DECLINED);
                    reason.set(context, "visit number " + visit + " belongs to another job");
                    return StepDecision.gracefulComplete(DECLINED);
                }
                runId = client.describeFlow(visit).getRunId();
            }
            visitRunId.set(context, runId);
            return StepDecision.goTo(AwaitVisit.class, 0);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait for the visit result, a withdrawal, or the next check of the visit job."
    final class AwaitVisit implements Step<Integer> {
        @Override public Class<Integer> getInputType() { return Integer.class; }

        @Override
        public Wait waitFor(Context context, Integer round) {
            return Wait.anyOf(
                    withdrawals.forOne(),
                    visitReports.forOne(),
                    Timer.byDuration(reconcileInterval, "reconcile-visit"));
        }

        @Override
        public StepDecision execute(Context context, Integer round) {
            if (!withdrawals.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(WithdrawApplication.class, null);
            }
            var reports = visitReports.getConditionResults(context);
            if (!reports.isEmpty()) {
                return StepDecision.goTo(RecordVisitOutcome.class, reports.get(0).outcome());
            }
            return StepDecision.goTo(ReconcileVisit.class, round);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Read the visit job's own run status in case it closed without reporting."
    final class ReconcileVisit implements Step<Integer> {
        @Override public Class<Integer> getInputType() { return Integer.class; }

        @Override
        public StepDecision execute(Context context, Integer round) {
            Client client = clientRef.get();
            String visit = visitNumber.get(context);
            FlowInfo info;
            try {
                info = client.describeFlow(visit);
            } catch (FlowNotFoundException missing) {
                return StepDecision.goTo(AwaitVisit.class, round + 1);
            }
            if (info.getStatus() == FlowStatus.RUNNING && info.getRunId().equals(visitRunId.get(context))) {
                return StepDecision.goTo(AwaitVisit.class, round + 1);
            }
            String outcome = "stopped"; // closed without a result: stopped or failed by someone else
            if (info.getRunId().equals(visitRunId.get(context)) && info.getStatus() == FlowStatus.COMPLETED) {
                FlowResult result = client.waitForFlow(visit, Duration.ofSeconds(5));
                outcome = result.getSingleOutput(String.class);
            }
            return StepDecision.goTo(RecordVisitOutcome.class, outcome);
        }
    }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Record the visit result: a pass goes to the counselor, anything else declines."
    final class RecordVisitOutcome implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(closureLock)).build();
        }

        @Override
        public StepDecision execute(Context context, String outcome) {
            String current = status.get(context);
            if (WITHDRAWN.equals(current)) {
                return StepDecision.goTo(WithdrawApplication.class, null); // withdrawal wins
            }
            if (!PENDING_VISIT.equals(current)) {
                return StepDecision.deadEnd();
            }
            visitOutcome.set(context, outcome);
            if ("pass".equals(outcome)) {
                status.set(context, AWAITING_DECISION);
                return StepDecision.goTo(AwaitDecision.class, null);
            }
            status.set(context, DECLINED);
            reason.set(context, "fail".equals(outcome) ? "home visit failed" : "home visit ended without a pass: " + outcome);
            return StepDecision.gracefulComplete(DECLINED);
        }
    }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Wait for the counselor's decision or a withdrawal; a withdrawal wins."
    final class AwaitDecision implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.anyOf(withdrawals.forOne(), decisions.forOne());
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(closureLock)).build();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (WITHDRAWN.equals(status.get(context)) || !withdrawals.getConditionResults(context).isEmpty()) {
                return StepDecision.goTo(WithdrawApplication.class, null);
            }
            var chosen = decisions.getConditionResults(context);
            if (chosen.isEmpty()) {
                return StepDecision.goTo(AwaitDecision.class, null);
            }
            status.set(context, chosen.get(0));
            return StepDecision.gracefulComplete(chosen.get(0));
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop a home visit that is still going so no visitor is sent, and close as withdrawn."
    final class WithdrawApplication implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            String stopped = stoppedVisitNumber.get(context);
            if (stopped != null) {
                Client client = clientRef.get();
                try {
                    HomeVisitFlow stub = client.newRpcStub(HomeVisitFlow.class, stopped);
                    client.invokeRPC(stub::stopVisit);
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException | FlowNotFoundException closed) {
                    // The visit job is already closed (or never started); the direct cancel below still applies.
                }
                visits.cancel(stopped); // idempotent; also covers a job closed without cancelling its booking
                visitStopConfirmed.set(context, true);
            }
            return StepDecision.gracefulComplete(WITHDRAWN);
        }
    }
}
