package shelter;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowTimeoutHandlerOptions;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;
import java.time.Duration;

public class HomeVisitFlow implements Flow<HomeVisitFlow.Visit> {
    public record Visit(String visitNumber, String applicationNumber, String applicant, String animal) {}
    public enum Stage {
        BOOKING, SCHEDULED, STOPPING, PASS, FAIL, CANCELLED, TIMED_OUT;

        public boolean finished() {
            return this == PASS || this == FAIL || this == CANCELLED || this == TIMED_OUT;
        }
    }

    public record State(Visit visit, String runId, Stage status) {}
    record Observation(VisitService.Status status) {}
    record Cancellation(Stage cause, boolean bookingUnconfirmed) {}

    private static final String STATE = "visit-status";
    private final Attribute<Visit> visit = Attribute.define("visit", Visit.class);
    private final Attribute<Stage> state = Attribute.define(STATE, Stage.class);
    private final Attribute<String> publishedRunId = Attribute.define("visit-run-id", String.class);
    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final RecordVisitStatus recordVisitStatus = new RecordVisitStatus();
    private final CancelVisit cancelVisit = new CancelVisit();
    private final VisitService service;
    private final Duration pollInterval;

    HomeVisitFlow(VisitService service, Duration pollInterval) {
        this.service = service;
        this.pollInterval = pollInterval;
    }

    StartFlowOptions options(Visit input, String requestId, boolean retry) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId).ignoreAlreadyStarted(true)
                .idReusePolicy(retry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW)
                .addAttribute(visit, input).addAttribute(state, Stage.BOOKING)
                .timeout(Duration.ofDays(21))
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .durability(StepDurability.SYNC).addLock(AttributeLock.of(state)).build())
                .build();
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visit, state, publishedRunId);
    }

    @Override
    public StepList<Visit> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(pollVisit, recordVisitStatus, cancelVisit);
    }

    @RPC
    public RPCResult<State> readVisit(Context context) {
        return RPCResult.of(new State(visit.get(context), context.getRunId(), state.get(context)));
    }

    State readPublishedVisit(Client client, String flowId, String runId) {
        var values = client.getAttributes(flowId, visit, state, publishedRunId);
        String published = values.get(publishedRunId).orElse("");
        if (published.isEmpty() || (!runId.isEmpty() && !runId.equals(published))) return null;
        return new State(values.get(visit).orElseThrow(), published, values.get(state).orElseThrow());
    }

    @RPC(lockAttributes = STATE)
    @SuppressWarnings("unchecked")
    public RPCResult<Stage> stopVisit(Context context) {
        Stage current = state.get(context);
        if (current.finished() || current == Stage.STOPPING) return RPCResult.of(current);
        state.set(context, Stage.STOPPING);
        return RPCResult.of(Stage.STOPPING,
                StepMovement.of(CancelVisit.class, new Cancellation(Stage.CANCELLED, current == Stage.BOOKING)))
                .withCancelingSteps(BookVisit.class, PollVisit.class, RecordVisitStatus.class);
    }

    @Override
    @SuppressWarnings("unchecked")
    public StepDecision handleTimeout(Context context) {
        Stage current = state.get(context);
        if (current.finished() || current == Stage.STOPPING) return StepDecision.deadEnd();
        state.set(context, Stage.STOPPING);
        return StepDecision.goTo(CancelVisit.class, new Cancellation(Stage.TIMED_OUT, current == Stage.BOOKING))
                .withCancelingSteps(BookVisit.class, PollVisit.class, RecordVisitStatus.class);
    }

    private String bookingReference(Context context) {
        return "shelter-visit-" + context.getRunId();
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Book the visit using the same service reference on every execution retry."
    final class BookVisit implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public StepDecision execute(Context context, Visit input) {
            VisitService.Status booked = service.book(input, bookingReference(context));
            return StepDecision.goTo(RecordVisitStatus.class, new Observation(booked));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait on a durable timer and check the visit service for a result."
    final class PollVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(pollInterval, "visit-poll"));
        }

        public StepDecision execute(Context context, Void input) {
            VisitService.Status status = service.status(visit.get(context).visitNumber());
            return StepDecision.goTo(RecordVisitStatus.class, new Observation(status));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Record the provider result or schedule the next status check."
    final class RecordVisitStatus implements Step<Observation> {
        public Class<Observation> getInputType() { return Observation.class; }
        public StepOptions getStepOptions() {
            return FlowOptions.stateChange().addExecuteLock(AttributeLock.of(state)).build();
        }

        public StepDecision execute(Context context, Observation input) {
            Stage current = state.get(context);
            if (current == Stage.STOPPING) return StepDecision.deadEnd();
            if (current == Stage.BOOKING) publishedRunId.set(context, context.getRunId());
            switch (input.status()) {
                case SCHEDULED -> {
                    if (current != Stage.SCHEDULED) state.set(context, Stage.SCHEDULED);
                    return StepDecision.goTo(PollVisit.class, null);
                }
                case PASS -> state.set(context, Stage.PASS);
                case FAIL -> state.set(context, Stage.FAIL);
                case CANCELLED -> state.set(context, Stage.CANCELLED);
            }
            return StepDecision.forceComplete(state.get(context));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Cancel the visit and reconcile any booking whose response was still in flight."
    final class CancelVisit implements Step<Cancellation> {
        public Class<Cancellation> getInputType() { return Cancellation.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public StepDecision execute(Context context, Cancellation input) {
            Visit details = visit.get(context);
            VisitService.Status status = service.cancel(details.visitNumber());
            if (input.bookingUnconfirmed()) {
                // Settle a possible late booking before this run can close and a retry can start.
                service.book(details, bookingReference(context));
                status = service.cancel(details.visitNumber());
            }
            Stage terminal = switch (status) {
                case CANCELLED -> input.cause();
                case PASS -> Stage.PASS;
                case FAIL -> Stage.FAIL;
                case SCHEDULED -> throw new IllegalStateException("Visit cancellation is still pending");
            };
            if (input.bookingUnconfirmed()) publishedRunId.set(context, context.getRunId());
            state.set(context, terminal);
            return StepDecision.forceComplete(terminal);
        }
    }
}
