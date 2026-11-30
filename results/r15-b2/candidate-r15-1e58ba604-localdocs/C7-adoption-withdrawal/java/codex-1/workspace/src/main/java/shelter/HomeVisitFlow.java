package shelter;

import io.superdurable.dex.*;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.time.Duration;

public class HomeVisitFlow implements Flow<HomeVisitFlow.Visit> {
    public record Visit(String visitNumber, String applicationNumber, String applicant, String animal) {}
    public enum Phase {
        BOOKING, SCHEDULED, STOPPING, PASS, FAIL, CANCELLED, TIMED_OUT, SERVICE_ERROR, CLEANUP_FAILED
    }
    public enum StopReason { REQUESTED, DEADLINE, SERVICE_ERROR }
    public record State(Phase phase, StopReason stopReason, VisitService.Status providerStatus) {}
    public record Snapshot(Visit visit, State state) {}

    final Attribute<Visit> identity = Attribute.define("visit", Visit.class);
    final Attribute<State> state = Attribute.define("visit-state", State.class);
    private final Attribute<Boolean> bookingSettled = Attribute.define("booking-settled", Boolean.class);
    private final Channel<Boolean> bookingFinished = Channel.define("booking-finished", Boolean.class);

    private final VisitService service;
    private final Duration pollInterval;
    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final RecordVisitResult recordVisitResult = new RecordVisitResult();
    private final BookingError bookingError = new BookingError();
    private final StatusError statusError = new StatusError();
    private final CancelVisit cancelVisit = new CancelVisit();
    private final ConfirmCancellation confirmCancellation = new ConfirmCancellation();
    private final CancellationError cancellationError = new CancellationError();

    HomeVisitFlow(VisitService service, Duration pollInterval) {
        this.service = service;
        this.pollInterval = pollInterval;
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(identity, state, bookingSettled, bookingFinished);
    }

    @Override
    public StepList<Visit> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(pollVisit, recordVisitResult, bookingError,
                statusError, cancelVisit, confirmCancellation, cancellationError);
    }

    StartFlowOptions startOptions(Visit visit, String requestId, IdReusePolicy reusePolicy) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId).ignoreAlreadyStarted(true).idReusePolicy(reusePolicy)
                .timeout(Duration.ofDays(21)).timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .addLock(AttributeLock.of(state)).build())
                .addAttribute(identity, visit).addAttribute(state, new State(Phase.BOOKING, null, null))
                .build();
    }

    @RPC
    public RPCResult<Snapshot> readVisit(Context context) {
        return RPCResult.of(new Snapshot(identity.get(context), state.get(context)));
    }

    @RPC(lockAttributes = "visit-state")
    @SuppressWarnings("unchecked")
    public RPCResult<State> stopVisit(Context context) {
        State current = state.get(context);
        if (current.phase() == Phase.BOOKING || current.phase() == Phase.SCHEDULED) {
            State stopping = new State(Phase.STOPPING, StopReason.REQUESTED, current.providerStatus());
            state.set(context, stopping);
            return RPCResult.of(stopping, StepMovement.of(CancelVisit.class, null))
                    .withCancelingSteps(PollVisit.class, RecordVisitResult.class, StatusError.class);
        }
        return RPCResult.of(current);
    }

    @Override
    @SuppressWarnings("unchecked")
    public StepDecision handleTimeout(Context context) {
        if (state.get(context).phase() == Phase.STOPPING) {
            return StepDecision.deadEnd();
        }
        markStopping(context, StopReason.DEADLINE);
        return StepDecision.goTo(CancelVisit.class, null)
                .withCancelingSteps(PollVisit.class, RecordVisitResult.class, StatusError.class);
    }

    private void markStopping(Context context, StopReason reason) {
        state.set(context, new State(Phase.STOPPING, reason, state.get(context).providerStatus()));
    }

    private StepOptions.Builder providerCall() {
        return StepOptions.newBuilder()
                .executeMethodTimeout(Duration.ofSeconds(15))
                .heartbeatTimeout(Duration.ofSeconds(15))
                .executeRetry(RetryPolicy.newBuilder().maximumAttempts(4)
                        .initialInterval(Duration.ofSeconds(1)).build());
    }

    private StepOptions lockedState() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
    }

    private void bookingFinished(Context context) {
        bookingSettled.set(context, true);
        bookingFinished.publish(context, true);
    }

    @FunctionalInterface
    private interface ProviderCall {
        VisitService.Status run() throws IOException, InterruptedException;
    }

    private VisitService.Status call(ProviderCall call) {
        try {
            return call.run();
        } catch (IOException failed) {
            throw new UncheckedIOException(failed);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Visit service call interrupted", interrupted);
        }
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Book the visit using a reference that identifies this run."
    final class BookVisit implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }

        public StepOptions getStepOptions() {
            return providerCall().onExecuteFailureProceedTo(BookingError.class).build();
        }

        public StepDecision execute(Context context, Visit visit) {
            VisitService.Status result = call(() -> service.book(visit, "home-visit-" + context.getRunId()));
            bookingFinished(context);
            return StepDecision.goTo(RecordVisitResult.class, result);
        }
    }

    // dex:group group-id:visit group-label:"Visit"
    // dex:explanation text:"Wait briefly and look up the provider's latest result by visit number."
    final class PollVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() {
            return providerCall().onExecuteFailureProceedTo(StatusError.class).build();
        }

        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(pollInterval));
        }

        public StepDecision execute(Context context, Void input) {
            VisitService.Status result = call(() -> service.status(identity.get(context).visitNumber()));
            return StepDecision.goTo(RecordVisitResult.class, result);
        }
    }

    // dex:group group-id:visit group-label:"Visit"
    // dex:explanation text:"Record a completed visit or schedule another status check."
    final class RecordVisitResult implements Step<VisitService.Status> {
        public Class<VisitService.Status> getInputType() { return VisitService.Status.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public StepDecision execute(Context context, VisitService.Status result) {
            if (state.get(context).phase() == Phase.STOPPING) {
                return StepDecision.deadEnd();
            }
            State next = new State(Phase.valueOf(result.name()), null, result);
            state.set(context, next);
            if (result == VisitService.Status.SCHEDULED) {
                return StepDecision.goTo(PollVisit.class, null);
            }
            return StepDecision.forceComplete(next);
        }
    }

    // dex:group group-id:cleanup group-label:"Cleanup"
    // dex:explanation text:"Settle the booking branch and request cleanup after repeated booking errors."
    final class BookingError implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public StepDecision execute(Context context, Visit visit) {
            bookingFinished(context);
            if (state.get(context).phase() == Phase.STOPPING) {
                return StepDecision.deadEnd();
            }
            markStopping(context, StopReason.SERVICE_ERROR);
            return StepDecision.goTo(CancelVisit.class, null);
        }
    }

    // dex:group group-id:cleanup group-label:"Cleanup"
    // dex:explanation text:"Request cleanup if the visit service repeatedly fails to report status."
    final class StatusError implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() { return lockedState(); }

        public StepDecision execute(Context context, Void input) {
            if (state.get(context).phase() == Phase.STOPPING) {
                return StepDecision.deadEnd();
            }
            markStopping(context, StopReason.SERVICE_ERROR);
            return StepDecision.goTo(CancelVisit.class, null);
        }
    }

    // dex:group group-id:cleanup group-label:"Cleanup"
    // dex:explanation text:"Ask the provider to cancel immediately, including while booking is underway."
    final class CancelVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() {
            return providerCall().onExecuteFailureProceedTo(ConfirmCancellation.class).build();
        }

        public StepDecision execute(Context context, Void input) {
            VisitService.Status result = call(() -> service.cancel(identity.get(context).visitNumber()));
            if (!Boolean.TRUE.equals(bookingSettled.get(context))) {
                return StepDecision.goTo(ConfirmCancellation.class, null);
            }
            return StepDecision.forceComplete(recordStop(context, result));
        }
    }

    // dex:group group-id:cleanup group-label:"Cleanup"
    // dex:explanation text:"Confirm provider cancellation after the booking branch has settled."
    final class ConfirmCancellation implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() {
            return providerCall().onExecuteFailureProceedTo(CancellationError.class).build();
        }

        public Wait waitFor(Context context, Void input) {
            if (Boolean.TRUE.equals(bookingSettled.get(context))) {
                return Wait.skipImmediately();
            }
            return Wait.until(bookingFinished.forOne());
        }

        public StepDecision execute(Context context, Void input) {
            VisitService.Status result = call(() -> service.cancel(identity.get(context).visitNumber()));
            return StepDecision.forceComplete(recordStop(context, result));
        }
    }

    // dex:group group-id:cleanup group-label:"Cleanup"
    // dex:explanation text:"Record an unconfirmed cleanup after the provider retry budget is exhausted."
    final class CancellationError implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepDecision execute(Context context, Void input) {
            State stopped = new State(Phase.CLEANUP_FAILED, state.get(context).stopReason(), null);
            state.set(context, stopped);
            return StepDecision.forceFail("Could not confirm provider cancellation");
        }
    }

    private State recordStop(Context context, VisitService.Status result) {
        if (result == VisitService.Status.SCHEDULED) {
            throw new IllegalStateException("Provider still reports a scheduled visit");
        }
        StopReason reason = state.get(context).stopReason();
        Phase phase = switch (reason) {
            case REQUESTED -> Phase.valueOf(result.name());
            case DEADLINE -> result == VisitService.Status.CANCELLED ? Phase.TIMED_OUT : Phase.valueOf(result.name());
            case SERVICE_ERROR -> Phase.SERVICE_ERROR;
        };
        State stopped = new State(phase, reason, result);
        state.set(context, stopped);
        return stopped;
    }
}
