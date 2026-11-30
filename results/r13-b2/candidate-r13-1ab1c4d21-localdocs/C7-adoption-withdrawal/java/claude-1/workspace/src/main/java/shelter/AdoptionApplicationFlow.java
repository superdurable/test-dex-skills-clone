package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.time.Duration;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import shelter.Dtos.ApplicationRequest;
import shelter.Dtos.Decision;
import shelter.Dtos.RpcOutcome;
import shelter.Dtos.VisitRequest;
import shelter.Dtos.VisitResult;
import shelter.Dtos.Withdrawal;

/**
 * One adoption application (Flow ID = application number).
 *
 * Status: HOME_VISIT -> AWAITING_DECISION -> APPROVED | DECLINED, or WITHDRAWN from either open state.
 * The status Attribute is the single arbiter. Every RPC that changes it (visit result, counselor decision,
 * withdrawal) and the Step that acts on it hold the same lock on it, so exactly one of two simultaneous events
 * is applied, and a withdrawal that commits first makes every later result or decision a no-op. The Steps never
 * hold the lock across an external call.
 */
public class AdoptionApplicationFlow implements Flow<ApplicationRequest> {
    public static final String HOME_VISIT = "HOME_VISIT";
    public static final String AWAITING_DECISION = "AWAITING_DECISION";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    public final Attribute<String> status = Attribute.define("status", String.class);
    public final Attribute<String> applicationNumber = Attribute.define("application-number", String.class);
    public final Attribute<String> applicant = Attribute.define("applicant", String.class);
    public final Attribute<String> animal = Attribute.define("animal", String.class);
    public final Attribute<String> visitNumber = Attribute.define("visit-number", String.class);
    public final Attribute<String> visitResult = Attribute.define("visit-result", String.class);
    /** Set by a withdrawal that found the visit still going: the visit number that has to be (and then was) stopped. */
    public final Attribute<String> stoppedVisitNumber = Attribute.define("stopped-visit-number", String.class);
    public final Attribute<String> decisionBy = Attribute.define("decision-by", String.class);
    public final Attribute<String> decisionNote = Attribute.define("decision-note", String.class);
    public final Attribute<String> reason = Attribute.define("reason", String.class);
    /** Wakes the waiting Step after the status changed. */
    public final Channel<String> signals = Channel.define("signals", String.class);

    private final VisitServiceClient service;
    private final AtomicReference<Client> client;

    private final StartHomeVisit startHomeVisit = new StartHomeVisit();
    private final AwaitEvent awaitEvent = new AwaitEvent();
    private final ReconcileVisit reconcileVisit = new ReconcileVisit();
    private final StopVisit stopVisit = new StopVisit();
    private final CloseWithdrawn closeWithdrawn = new CloseWithdrawn();

    public AdoptionApplicationFlow(VisitServiceClient service, AtomicReference<Client> client) {
        this.service = service;
        this.client = client;
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(startHomeVisit).otherSteps(awaitEvent, reconcileVisit, stopVisit, closeWithdrawn);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, applicationNumber, applicant, animal, visitNumber, visitResult,
                stoppedVisitNumber, decisionBy, decisionNote, reason, signals);
    }

    public static String defaultVisitNumber(String applicationNumber) {
        return "HV-" + applicationNumber;
    }

    public static StartFlowOptions startOptions(ApplicationRequest req, String requestId, AdoptionApplicationFlow flow) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .addAttribute(flow.status, HOME_VISIT)
                .addAttribute(flow.applicationNumber, req.applicationNumber())
                .addAttribute(flow.applicant, req.applicant())
                .addAttribute(flow.animal, req.animal())
                .addAttribute(flow.visitNumber, defaultVisitNumber(req.applicationNumber()))
                .build();
    }

    // ---- RPCs: the write path. All lock the status so that they are ordered with each other and with the Steps.

    /** Called by the home visit when it ended. */
    @RPC(lockAttributes = {"status"})
    public RPCResult<RpcOutcome> reportVisitResult(Context context, VisitResult result) {
        String current = status.get(context);
        String expected = visitNumber.get(context);
        if (!HOME_VISIT.equals(current) || (expected != null && !expected.equals(result.visitNumber()))) {
            return RPCResult.of(new RpcOutcome(false, current, "visit result ignored"));
        }
        visitResult.set(context, result.result());
        if ("pass".equals(result.result())) {
            status.set(context, AWAITING_DECISION);
        } else {
            status.set(context, DECLINED);
            reason.set(context, "home visit " + result.result());
        }
        signals.publish(context, "visit-result");
        return RPCResult.of(new RpcOutcome(true, status.get(context), "visit result recorded"));
    }

    /** The adoption counselor approves or declines after a passed visit. */
    @RPC(lockAttributes = {"status"})
    public RPCResult<RpcOutcome> decide(Context context, Decision decision) {
        String current = status.get(context);
        if (!AWAITING_DECISION.equals(current)) {
            String why = HOME_VISIT.equals(current) ? "home visit has not passed yet"
                    : "application is already " + current;
            return RPCResult.of(new RpcOutcome(false, current, why));
        }
        status.set(context, decision.approve() ? APPROVED : DECLINED);
        decisionBy.set(context, decision.counselor());
        decisionNote.set(context, decision.note());
        if (!decision.approve()) reason.set(context, "declined by counselor");
        signals.publish(context, "decision");
        return RPCResult.of(new RpcOutcome(true, status.get(context), "decision recorded"));
    }

    /** The applicant withdraws, until the counselor has decided. Wins over a visit result or decision in the same moment. */
    @RPC(lockAttributes = {"status"})
    public RPCResult<RpcOutcome> withdraw(Context context, Withdrawal withdrawal) {
        String current = status.get(context);
        if (!HOME_VISIT.equals(current) && !AWAITING_DECISION.equals(current)) {
            return RPCResult.of(new RpcOutcome(false, current, "withdrawal changes nothing: application is " + current));
        }
        if (HOME_VISIT.equals(current)) {
            stoppedVisitNumber.set(context, visitNumber.get(context));
        }
        status.set(context, WITHDRAWN);
        reason.set(context, withdrawal == null ? null : withdrawal.reason());
        signals.publish(context, "withdrawal");
        return RPCResult.of(new RpcOutcome(true, WITHDRAWN, "application withdrawn"));
    }

    // ---- Steps

    private static RetryPolicy callRetry() {
        return RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofMinutes(1))
                .totalDuration(Duration.ofDays(30)).build();
    }

    private static StepOptions externalStepOptions() {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(120)).executeRetry(callRetry()).build();
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Start the home visit as its own tracked Flow, unless the applicant already withdrew."
    final class StartHomeVisit implements Step<ApplicationRequest> {
        public Class<ApplicationRequest> getInputType() { return ApplicationRequest.class; }

        public StepOptions getStepOptions() { return externalStepOptions(); }

        public StepDecision execute(Context context, ApplicationRequest app) {
            if (WITHDRAWN.equals(status.get(context))) {
                return StepDecision.goTo(AwaitEvent.class, (Void) null);
            }
            Client c = client.get();
            HomeVisitFlow visitFlow = visitFlow();
            // A partner may already run a visit under our default number: take the next number then.
            for (int n = 0; n < 50; n++) {
                String number = n == 0 ? defaultVisitNumber(app.applicationNumber())
                        : defaultVisitNumber(app.applicationNumber()) + "-" + (n + 1);
                try {
                    // Stable request ID: a retry of this Step attaches to the visit it already started.
                    c.startFlow(visitFlow, number,
                            new VisitRequest(number, app.applicationNumber(), app.applicant(), app.animal(),
                                    app.applicationNumber()),
                            HomeVisitFlow.startOptions("application-" + app.applicationNumber() + "-visit-" + n));
                } catch (FlowAlreadyStartedException other) {
                    continue; // a different request (a partner) owns this visit number: take the next one
                }
                visitNumber.set(context, number);
                return StepDecision.goTo(AwaitEvent.class, (Void) null);
            }
            throw new IllegalStateException("no free visit number for application " + app.applicationNumber());
        }
    }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Wait for a visit result, a counselor decision or a withdrawal; close when the status is final."
    final class AwaitEvent implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build();
        }

        public Wait waitFor(Context context, Void input) {
            if (HOME_VISIT.equals(status.get(context))) {
                // Backstop: if the visit ended without reporting (e.g. it was stopped by its own number), look it up.
                return Wait.anyOf(signals.forOne(), Timer.byDuration(Duration.ofMinutes(30)));
            }
            return Wait.until(signals.forOne());
        }

        public StepDecision execute(Context context, Void input) {
            String current = status.get(context);
            boolean signalled = !signals.getConditionResults(context).isEmpty();
            switch (current) {
                case WITHDRAWN:
                    return stoppedVisitNumber.get(context) != null
                            ? StepDecision.goTo(StopVisit.class, visitNumber.get(context))
                            : StepDecision.goTo(CloseWithdrawn.class, "");
                case APPROVED:
                case DECLINED:
                    return StepDecision.gracefulComplete(current);
                case HOME_VISIT:
                    return signalled ? StepDecision.goTo(AwaitEvent.class, (Void) null)
                            : StepDecision.goTo(ReconcileVisit.class, visitNumber.get(context));
                default:
                    return StepDecision.goTo(AwaitEvent.class, (Void) null);
            }
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Read the visit by its number and report its result to this application if it never did."
    final class ReconcileVisit implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepOptions getStepOptions() { return externalStepOptions(); }

        public StepDecision execute(Context context, String number) {
            Client c = client.get();
            HomeVisitFlow visitFlow = visitFlow();
            String result = null;
            try {
                result = c.getAttributes(number, visitFlow.visitResult).get(visitFlow.visitResult).orElse(null);
                if (result == null) {
                    FlowStatus s = c.describeFlow(number).getStatus();
                    if (s != FlowStatus.RUNNING && s != FlowStatus.COMPLETED) result = "cancelled";
                }
            } catch (FlowNotFoundException notStarted) {
                // nothing to reconcile yet
            }
            if (result != null) {
                AdoptionApplicationFlow self = c.newRpcStub(AdoptionApplicationFlow.class, context.getFlowId());
                c.invokeRPC(self::reportVisitResult, new VisitResult(number, result));
            }
            return StepDecision.goTo(AwaitEvent.class, (Void) null);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop the home visit that was still going, so that no visitor is sent."
    final class StopVisit implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepOptions getStepOptions() { return externalStepOptions(); }

        public StepDecision execute(Context context, String number) {
            Client c = client.get();
            boolean visitExists = true;
            try {
                HomeVisitFlow stub = c.newRpcStub(HomeVisitFlow.class, number);
                c.invokeRPC(stub::stopVisit, "application " + context.getFlowId() + " withdrawn");
            } catch (FlowNotFoundException missing) {
                visitExists = false;
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
                // The visit run already ended; the cancellation below changes nothing for a finished visit.
            }
            if (visitExists) {
                try {
                    // Do not wait for the visit Flow to notice: cancel the booking directly. Idempotent.
                    service.cancel(number);
                } catch (IOException e) {
                    throw new IllegalStateException(e.getMessage(), e);
                }
            }
            return StepDecision.goTo(CloseWithdrawn.class, visitExists ? number : "");
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Record which visit was stopped and close the application as withdrawn."
    final class CloseWithdrawn implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build();
        }

        public StepDecision execute(Context context, String number) {
            if (number != null && !number.isEmpty()) stoppedVisitNumber.set(context, number);
            else stoppedVisitNumber.delete(context); // the visit was never started
            return StepDecision.gracefulComplete(WITHDRAWN);
        }
    }

    private HomeVisitFlow visitFlow() {
        return visitFlowRef.get();
    }

    private final AtomicReference<HomeVisitFlow> visitFlowRef = new AtomicReference<>();

    /** The registered visit Flow instance; the Client needs the exact definition objects it was registered with. */
    public void setVisitFlow(HomeVisitFlow flow) {
        visitFlowRef.set(flow);
    }
}
