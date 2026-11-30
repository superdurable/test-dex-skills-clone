package shelter;

import io.superdurable.dex.*;
import java.time.Duration;

@SuppressWarnings("unchecked")
public class HomeVisitFlow implements Flow<HomeVisitFlow.Visit> {
    public record Visit(String visitNumber, String applicationNumber, String applicant, String animal) {}

    public record Job(Visit visit, String previousRunId, String originalRunId) {}

    public enum Phase {
        BOOKING, SCHEDULED, STOPPING, PASS, FAIL, CANCELLED, EXPIRED, UNAVAILABLE
    }

    public enum StopReason { REQUESTED, DEADLINE, SERVICE_ERROR }

    public record Snapshot(Job job, Phase phase, StopReason stopReason) {}

    enum Booking { SUBMITTING, SETTLED, SKIPPED }

    public final Attribute<Job> job = Attribute.define("visit-job", Job.class);
    public final Attribute<Phase> phase = Attribute.define("visit-phase", Phase.class);
    public final Attribute<Booking> booking = Attribute.define("booking", Booking.class);
    public final Attribute<StopReason> stopReason = Attribute.define("stop-reason", StopReason.class);

    private final VisitService service;
    private final Duration pollInterval;
    private final PrepareBooking prepareBooking = new PrepareBooking();
    private final BookVisit bookVisit = new BookVisit();
    private final ObserveBooking observeBooking = new ObserveBooking();
    private final BookingFailed bookingFailed = new BookingFailed();
    private final PollVisit pollVisit = new PollVisit();
    private final RecordVisitOutcome recordVisitOutcome = new RecordVisitOutcome();
    private final PollFailed pollFailed = new PollFailed();
    private final CancelVisit cancelVisit = new CancelVisit();

    HomeVisitFlow(VisitService service, Duration pollInterval) {
        this.service = service;
        this.pollInterval = pollInterval;
    }

    @Override
    public StepList<Visit> getSteps() {
        return StepList.startStep(prepareBooking).otherSteps(
                bookVisit, observeBooking, bookingFailed, pollVisit, recordVisitOutcome, pollFailed, cancelVisit);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(job, phase, booking, stopReason);
    }

    FlowTimeoutHandlerOptions timeoutOptions() {
        return FlowTimeoutHandlerOptions.newBuilder().addLock(AttributeLock.of(phase)).build();
    }

    @RPC
    public RPCResult<Snapshot> readVisit(Context context) {
        return RPCResult.of(new Snapshot(job.get(context), phase.get(context), stopReason.get(context)));
    }

    @RPC(lockAttributes = {"visit-phase"})
    public RPCResult<Phase> stopVisit(Context context) {
        Phase current = phase.get(context);
        if (current != Phase.BOOKING && current != Phase.SCHEDULED) {
            return RPCResult.of(current);
        }
        beginStopping(context, StopReason.REQUESTED);
        return RPCResult.of(Phase.STOPPING, StepMovement.of(CancelVisit.class, null))
                .withCancelingSteps(PollVisit.class, RecordVisitOutcome.class, PollFailed.class);
    }

    @Override
    public StepDecision handleTimeout(Context context) {
        Phase current = phase.get(context);
        if (current != Phase.BOOKING && current != Phase.SCHEDULED) {
            return StepDecision.deadEnd();
        }
        beginStopping(context, StopReason.DEADLINE);
        return StepDecision.goTo(CancelVisit.class, null)
                .withCancelingSteps(PollVisit.class, RecordVisitOutcome.class, PollFailed.class);
    }

    private void beginStopping(Context context, StopReason reason) {
        if (booking.get(context) == null) {
            booking.set(context, Booking.SKIPPED);
        }
        stopReason.set(context, reason);
        phase.set(context, Phase.STOPPING);
    }

    private StepOptions phaseLocked() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(phase)).build();
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Commit permission to submit the booking before contacting the provider."
    final class PrepareBooking implements Step<Visit> {
        @Override public Class<Visit> getInputType() { return Visit.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, Visit visit) {
            if (phase.get(context) != Phase.BOOKING) {
                return StepDecision.deadEnd();
            }
            booking.set(context, Booking.SUBMITTING);
            return StepDecision.goTo(BookVisit.class, visit);
        }
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Book the visit with a reference that stays the same across attempts."
    final class BookVisit implements Step<Visit> {
        @Override public Class<Visit> getInputType() { return Visit.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(15))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(4).totalDuration(Duration.ofMinutes(1)).build())
                    .onExecuteFailureProceedTo(BookingFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Visit visit) {
            // Once admitted, finish submitting this reference so an early cancellation
            // applies to this booking before staff can reopen the visit number.
            service.book(visit, "shelter-home-visit-" + context.getRunId());
            return StepDecision.goTo(ObserveBooking.class, null);
        }
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Record that booking settled and start checking the provider."
    final class ObserveBooking implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, Void input) {
            booking.set(context, Booking.SETTLED);
            if (phase.get(context) == Phase.STOPPING) {
                return StepDecision.deadEnd();
            }
            phase.set(context, Phase.SCHEDULED);
            return StepDecision.goTo(PollVisit.class, null);
        }
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Reconcile a booking whose provider response could not be confirmed."
    final class BookingFailed implements Step<Visit> {
        @Override public Class<Visit> getInputType() { return Visit.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, Visit input) {
            booking.set(context, Booking.SETTLED);
            if (phase.get(context) == Phase.STOPPING) {
                return StepDecision.deadEnd();
            }
            beginStopping(context, StopReason.SERVICE_ERROR);
            return StepDecision.goTo(CancelVisit.class, null);
        }
    }

    // dex:group group-id:result group-label:"Visit result"
    // dex:explanation text:"Check the visit service after a durable delay."
    final class PollVisit implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(15))
                    .onExecuteFailureProceedTo(PollFailed.class).build();
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(pollInterval, "visit-poll"));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            VisitService.Status status = service.status(job.get(context).visit().visitNumber());
            if (status == VisitService.Status.SCHEDULED) {
                return StepDecision.goTo(PollVisit.class, null);
            }
            return StepDecision.goTo(RecordVisitOutcome.class, status);
        }
    }

    // dex:group group-id:result group-label:"Visit result"
    // dex:explanation text:"Commit the visit's terminal result."
    final class RecordVisitOutcome implements Step<VisitService.Status> {
        @Override public Class<VisitService.Status> getInputType() { return VisitService.Status.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, VisitService.Status result) {
            if (phase.get(context) != Phase.SCHEDULED) {
                return StepDecision.deadEnd();
            }
            Phase outcome = providerOutcome(result);
            phase.set(context, outcome);
            return StepDecision.forceComplete(outcome);
        }
    }

    // dex:group group-id:result group-label:"Visit result"
    // dex:explanation text:"Cancel a visit that can no longer be monitored."
    final class PollFailed implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override public StepOptions getStepOptions() { return phaseLocked(); }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (phase.get(context) != Phase.SCHEDULED) {
                return StepDecision.deadEnd();
            }
            beginStopping(context, StopReason.SERVICE_ERROR);
            return StepDecision.goTo(CancelVisit.class, null);
        }
    }

    // dex:group group-id:cancellation group-label:"Cancellation"
    // dex:explanation text:"Cancel promptly and confirm the final status once booking has settled."
    final class CancelVisit implements Step<Boolean> {
        @Override public Class<Boolean> getInputType() { return Boolean.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(15)).build();
        }

        @Override
        public Wait waitFor(Context context, Boolean retry) {
            if (!Boolean.TRUE.equals(retry) || booking.get(context) != Booking.SUBMITTING) {
                return Wait.skipImmediately();
            }
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1), "booking-settlement"));
        }

        @Override
        public StepDecision execute(Context context, Boolean retry) {
            Booking current = booking.get(context);
            StopReason reason = stopReason.get(context);
            if (current == Booking.SKIPPED) {
                Phase outcome = cancelledOutcome(reason);
                phase.set(context, outcome);
                return StepDecision.forceComplete(outcome);
            }
            VisitService.Status result = service.cancel(job.get(context).visit().visitNumber());
            if (current == Booking.SUBMITTING) {
                return StepDecision.goTo(CancelVisit.class, true);
            }
            if (result == VisitService.Status.SCHEDULED) {
                throw new IllegalStateException("The provider has not confirmed cancellation");
            }
            Phase outcome = providerOutcome(result);
            if (outcome == Phase.CANCELLED) {
                outcome = cancelledOutcome(reason);
            }
            phase.set(context, outcome);
            return StepDecision.forceComplete(outcome);
        }
    }

    private static Phase cancelledOutcome(StopReason reason) {
        return switch (reason) {
            case REQUESTED -> Phase.CANCELLED;
            case DEADLINE -> Phase.EXPIRED;
            case SERVICE_ERROR -> Phase.UNAVAILABLE;
        };
    }

    private static Phase providerOutcome(VisitService.Status status) {
        return switch (status) {
            case PASS -> Phase.PASS;
            case FAIL -> Phase.FAIL;
            case CANCELLED -> Phase.CANCELLED;
            case SCHEDULED -> throw new IllegalArgumentException("Scheduled is not a visit outcome");
        };
    }
}
