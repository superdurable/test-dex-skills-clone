package shelter;

import io.superdurable.dex.*;

import java.time.Duration;

public class HomeVisitFlow implements Flow<HomeVisitFlow.Visit> {
    static final String APPLICATION_VISIT_PREFIX = "adoption-";
    private static final Duration LIMIT = Duration.ofDays(21);

    public record Visit(String visitNumber, String applicationNumber, String applicant, String animal) {}
    public enum Status { BOOKING, SCHEDULED, STOPPING, PASS, FAIL, CANCELLED, TIMED_OUT, ERROR }
    public enum StopReason { STAFF, WITHDRAWAL, DEADLINE, SERVICE_ERROR }
    public record State(Visit visit, Status status, StopReason stopReason) {
        State with(Status next, StopReason reason) {
            return new State(visit, next, reason);
        }
    }

    public final Attribute<State> state = Attribute.define("visit-state", State.class);
    public final Attribute<Boolean> bookingStarted = Attribute.define("booking-started", Boolean.class);
    public final Attribute<String> retryOf = Attribute.define("retry-of", String.class);
    private final VisitService service;

    private final PrepareBooking prepareBooking = new PrepareBooking();
    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final RecordStatus recordStatus = new RecordStatus();
    private final ReconcileVisitError reconcileVisitError = new ReconcileVisitError();
    private final CancelVisit cancelVisit = new CancelVisit();

    HomeVisitFlow(VisitService service) {
        this.service = service;
    }

    static String id(String visitNumber) {
        return "visit-" + visitNumber;
    }

    String start(Client client, Visit visit, String requestId, String previousRun) {
        return client.startFlow(this, id(visit.visitNumber()), visit, StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(previousRun != null ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW)
                .timeout(LIMIT)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .addLock(AttributeLock.of(state)).build())
                .addAttribute(state, new State(visit, Status.BOOKING, null))
                .addAttribute(bookingStarted, false)
                .addAttribute(retryOf, previousRun)
                .build());
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, bookingStarted, retryOf);
    }

    @Override
    public StepList<Visit> getSteps() {
        return StepList.startStep(prepareBooking)
                .otherSteps(bookVisit, pollVisit, recordStatus, reconcileVisitError, cancelVisit);
    }

    @SuppressWarnings("unchecked")
    @RPC(lockAttributes = "visit-state")
    public RPCResult<Status> stopVisit(Context context, StopReason reason) {
        if (reason != StopReason.STAFF && reason != StopReason.WITHDRAWAL) {
            throw new IllegalArgumentException("Invalid stop reason");
        }
        State current = state.get(context);
        if (!canStop(current)) return RPCResult.of(current.status());
        state.set(context, current.with(Status.STOPPING, reason));
        return RPCResult.of(Status.STOPPING, StepMovement.of(CancelVisit.class, null))
                .withCancelingSteps(PrepareBooking.class, BookVisit.class, PollVisit.class,
                        RecordStatus.class, ReconcileVisitError.class);
    }

    @Override
    @SuppressWarnings("unchecked")
    public StepDecision handleTimeout(Context context) {
        State current = state.get(context);
        if (!canStop(current)) return StepDecision.deadEnd();
        state.set(context, current.with(Status.STOPPING, StopReason.DEADLINE));
        return StepDecision.goTo(CancelVisit.class, null)
                .withCancelingSteps(PrepareBooking.class, BookVisit.class, PollVisit.class,
                        RecordStatus.class, ReconcileVisitError.class);
    }

    private boolean canStop(State current) {
        return current.status() == Status.BOOKING || current.status() == Status.SCHEDULED;
    }

    private StepOptions lockState() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state)).build();
    }

    private StepOptions providerReadOrBook() {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(15))
                .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofMinutes(2)).build())
                .onExecuteFailureProceedTo(ReconcileVisitError.class).build();
    }

    // dex:group group-id:booking group-label:"Book visit"
    // dex:explanation text:"Record booking intent before contacting the visit service."
    final class PrepareBooking implements Step<Visit> {
        public Class<Visit> getInputType() { return Visit.class; }
        public StepOptions getStepOptions() { return lockState(); }

        public StepDecision execute(Context context, Visit visit) {
            if (!canStop(state.get(context))) return StepDecision.deadEnd();
            bookingStarted.set(context, true);
            return StepDecision.goTo(BookVisit.class, 0);
        }
    }

    // dex:group group-id:booking group-label:"Book visit"
    // dex:explanation text:"Book the visit using a reference that is stable across automatic retries."
    final class BookVisit implements Step<Integer> {
        public Class<Integer> getInputType() { return Integer.class; }
        public StepOptions getStepOptions() { return providerReadOrBook(); }

        public StepDecision execute(Context context, Integer completedChecks) {
            service.book(state.get(context).visit(), context.getRunId());
            // A replayed booking returns its original response, so check current status separately.
            return StepDecision.goTo(PollVisit.class, completedChecks);
        }
    }

    // dex:group group-id:observe group-label:"Observe visit"
    // dex:explanation text:"Read the visit service's current status after a durable delay."
    final class PollVisit implements Step<Integer> {
        public Class<Integer> getInputType() { return Integer.class; }
        public StepOptions getStepOptions() { return providerReadOrBook(); }

        public Wait waitFor(Context context, Integer completedChecks) {
            return Wait.until(Timer.byDuration(VisitPolling.interval(completedChecks)));
        }

        public StepDecision execute(Context context, Integer completedChecks) {
            State current = state.get(context);
            VisitService.Status observed = service.status(current.visit().visitNumber());
            if (observed == VisitService.Status.SCHEDULED && current.status() == Status.SCHEDULED) {
                return StepDecision.goTo(PollVisit.class, completedChecks + 1);
            }
            return StepDecision.goTo(RecordStatus.class, observed);
        }
    }

    // dex:group group-id:observe group-label:"Observe visit"
    // dex:explanation text:"Commit the service result or keep waiting for the visit."
    final class RecordStatus implements Step<VisitService.Status> {
        public Class<VisitService.Status> getInputType() { return VisitService.Status.class; }
        public StepOptions getStepOptions() { return lockState(); }

        public StepDecision execute(Context context, VisitService.Status observed) {
            State current = state.get(context);
            if (!canStop(current)) return StepDecision.deadEnd();
            Status status = fromService(observed);
            state.set(context, current.with(status, null));
            if (status == Status.SCHEDULED) return StepDecision.goTo(PollVisit.class, 1);
            return StepDecision.forceComplete(status);
        }
    }

    // dex:group group-id:observe group-label:"Observe visit"
    // dex:explanation text:"Start cancellation when booking or status retries are exhausted."
    final class ReconcileVisitError implements Step<Integer> {
        public Class<Integer> getInputType() { return Integer.class; }
        public StepOptions getStepOptions() { return lockState(); }

        public StepDecision execute(Context context, Integer completedChecks) {
            State current = state.get(context);
            if (!canStop(current)) return StepDecision.deadEnd();
            state.set(context, current.with(Status.STOPPING, StopReason.SERVICE_ERROR));
            return StepDecision.goTo(CancelVisit.class, null);
        }
    }

    // dex:group group-id:cancel group-label:"Stop visit"
    // dex:explanation text:"Confirm cancellation with the visit service and preserve an already finished result."
    final class CancelVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(25)).build();
        }

        public StepDecision execute(Context context, Void ignored) {
            State current = state.get(context);
            Status result = switch (current.stopReason()) {
                case DEADLINE -> Status.TIMED_OUT;
                case SERVICE_ERROR -> Status.ERROR;
                case WITHDRAWAL, STAFF -> Status.CANCELLED;
            };
            if (Boolean.TRUE.equals(bookingStarted.get(context))) {
                if (retryOf.get(context) != null) {
                    // The provider may still show the previous booking. Resolve this run's
                    // reference before cancelling by number, even if BookVisit was interrupted.
                    service.book(current.visit(), context.getRunId());
                }
                VisitService.Status observed = service.cancel(current.visit().visitNumber());
                if (observed == VisitService.Status.SCHEDULED) {
                    throw new IllegalStateException("Visit cancellation has not been confirmed");
                }
                if (observed != VisitService.Status.CANCELLED) result = fromService(observed);
            }
            state.set(context, current.with(result, current.stopReason()));
            return StepDecision.forceComplete(result);
        }
    }

    private static Status fromService(VisitService.Status status) {
        return switch (status) {
            case SCHEDULED -> Status.SCHEDULED;
            case PASS -> Status.PASS;
            case FAIL -> Status.FAIL;
            case CANCELLED -> Status.CANCELLED;
        };
    }
}
