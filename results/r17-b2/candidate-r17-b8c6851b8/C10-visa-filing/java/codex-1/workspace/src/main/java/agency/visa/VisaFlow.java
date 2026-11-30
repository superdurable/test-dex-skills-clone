package agency.visa;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.annotation.JsonValue;
import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;
import java.util.List;

public class VisaFlow implements Flow<VisaFlow.Application> {
    static final Duration APPLICATION_LIMIT = Duration.ofDays(14);
    private static final Duration CHECK_LIMIT = Duration.ofDays(3);
    private static final Duration CALL_LIMIT = Duration.ofSeconds(15);
    private static final StepOptions CLEANUP_OPTIONS = StepOptions.newBuilder()
            .executeMethodTimeout(CALL_LIMIT)
            .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofDays(1)).build())
            .build();

    public record Application(@JsonProperty("application_number") String applicationNumber,
                              String traveler, List<String> documents) {}

    public record Identity(String applicationNumber, String traveler) {}

    public enum Phase {
        SUBMITTING("submitting", false),
        SUBMISSION_FAILED("submission failed", true),
        CHECKING("checking", false),
        CHECK_OVERDUE("check overdue", false),
        REFUSED("refused", true),
        AWAITING_PICKUP("awaiting pickup", false),
        COMPLETED("completed", true),
        EXPIRED("expired", true);

        private final String label;
        private final boolean terminal;

        Phase(String label, boolean terminal) {
            this.label = label;
            this.terminal = terminal;
        }

        @JsonValue
        public String label() {
            return label;
        }

        boolean terminal() {
            return terminal;
        }
    }

    public record State(String applicationNumber, Phase phase, String caseNumber,
                        String checkStatus, String pickupSlot, long revision) {
        State change(Phase phase, String caseNumber, String checkStatus, String pickupSlot) {
            return new State(applicationNumber, phase, caseNumber, checkStatus, pickupSlot, revision + 1);
        }
    }

    public record PollRequest(String caseNumber, boolean immediate) {}
    public record CheckObservation(String status, long observedAtMillis) {}

    private enum StaffNotice {
        SUBMISSION_FAILED("Visa application submission failed after five attempts."),
        CHECK_OVERDUE("The consulate security check is overdue after three days.");

        private final String message;

        StaffNotice(String message) {
            this.message = message;
        }
    }

    final Attribute<State> state = Attribute.define("application-state", State.class);
    final Attribute<Long> revision = Attribute.define("application-revision", Long.class);
    final Attribute<Identity> identity = Attribute.define("application-identity", Identity.class);
    private final Attribute<Long> checkDeadline = Attribute.define("check-deadline", Long.class);
    private final Channel<String> pickupChosen = Channel.define("pickup-chosen", String.class);

    private final SubmitApplication submitApplication = new SubmitApplication();
    private final RecordSubmissionFailure recordSubmissionFailure = new RecordSubmissionFailure();
    private final PollSecurityCheck pollSecurityCheck = new PollSecurityCheck();
    private final ResumePolling resumePolling = new ResumePolling();
    private final RecordSecurityCheck recordSecurityCheck = new RecordSecurityCheck();
    private final FlagOverdueCheck flagOverdueCheck = new FlagOverdueCheck();
    private final NotifyStaff notifyStaff = new NotifyStaff();
    private final AwaitPickup awaitPickup = new AwaitPickup();
    private final WithdrawCase withdrawCase = new WithdrawCase();
    private final NotifyTraveler notifyTraveler = new NotifyTraveler();

    private final ConsulateServices services;
    private final Duration pollInterval;

    VisaFlow(ConsulateServices services, Duration pollInterval) {
        this.services = services;
        this.pollInterval = pollInterval;
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(submitApplication).otherSteps(recordSubmissionFailure, pollSecurityCheck,
                resumePolling, recordSecurityCheck, flagOverdueCheck, notifyStaff, awaitPickup,
                withdrawCase, notifyTraveler);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, revision, identity, checkDeadline, pickupChosen);
    }

    private void update(Context context, State next) {
        state.set(context, next);
        revision.set(context, next.revision());
    }

    private boolean pastApplicationDeadline(Context context) {
        return !Instant.now().isBefore(context.getFlowStartedAt().plus(APPLICATION_LIMIT));
    }

    private StepOptions.Builder withStateLock() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(state));
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application with a stable consulate reference."
    final class SubmitApplication implements Step<Application> {
        @Override public Class<Application> getInputType() { return Application.class; }

        @Override
        public StepOptions getStepOptions() {
            return withStateLock()
                    .executeMethodTimeout(CALL_LIMIT)
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Application application) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            String caseNumber = services.submit(application, context.getFlowId());
            State current = state.get(context);
            update(context, current.change(Phase.CHECKING, caseNumber, "received", null));
            checkDeadline.set(context, Instant.now().plus(CHECK_LIMIT).toEpochMilli());
            return StepDecision.goToMany(
                    StepMovement.of(PollSecurityCheck.class, new PollRequest(caseNumber, true)),
                    StepMovement.of(FlagOverdueCheck.class, null));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record the failed submission and schedule a staff notice."
    final class RecordSubmissionFailure implements Step<Application> {
        @Override public Class<Application> getInputType() { return Application.class; }
        @Override public StepOptions getStepOptions() { return withStateLock().build(); }

        @Override
        public StepDecision execute(Context context, Application application) {
            State current = state.get(context);
            if (pastApplicationDeadline(context) || current.phase() != Phase.SUBMITTING) {
                return StepDecision.deadEnd();
            }
            update(context, current.change(Phase.SUBMISSION_FAILED, null, null, null));
            return StepDecision.goTo(NotifyStaff.class, StaffNotice.SUBMISSION_FAILED);
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Look up the latest security check status in the consulate portal."
    final class PollSecurityCheck implements Step<PollRequest> {
        @Override public Class<PollRequest> getInputType() { return PollRequest.class; }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(CALL_LIMIT)
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .onExecuteFailureProceedTo(ResumePolling.class)
                    .build();
        }

        @Override
        public Wait waitFor(Context context, PollRequest poll) {
            if (poll.immediate()) {
                return Wait.skipImmediately();
            }
            return Wait.until(Timer.byDuration(pollInterval, "next-check"));
        }

        @Override
        public StepDecision execute(Context context, PollRequest poll) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            String status = services.check(poll.caseNumber());
            return StepDecision.goTo(RecordSecurityCheck.class,
                    new CheckObservation(status, Instant.now().toEpochMilli()));
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Schedule another lookup after the current lookup exhausts its retries."
    final class ResumePolling implements Step<PollRequest> {
        @Override public Class<PollRequest> getInputType() { return PollRequest.class; }

        @Override
        public StepDecision execute(Context context, PollRequest poll) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            return StepDecision.goTo(PollSecurityCheck.class, new PollRequest(poll.caseNumber(), false));
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Commit the observed check status and advance on approval or refusal."
    final class RecordSecurityCheck implements Step<CheckObservation> {
        @Override public Class<CheckObservation> getInputType() { return CheckObservation.class; }
        @Override public StepOptions getStepOptions() { return withStateLock().build(); }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, CheckObservation observation) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            State current = state.get(context);
            String status = observation.status();
            if (current.phase() == Phase.CHECKING && observation.observedAtMillis() >= checkDeadline.get(context)) {
                // A late portal result must not bypass an overdue Timer that has not run yet.
                update(context, current.change(Phase.CHECK_OVERDUE, current.caseNumber(),
                        current.checkStatus(), null));
                return StepDecision.goToMany(
                        StepMovement.of(NotifyStaff.class, StaffNotice.CHECK_OVERDUE),
                        StepMovement.of(RecordSecurityCheck.class, observation));
            }
            if ("refused".equals(status)) {
                update(context, current.change(Phase.REFUSED, current.caseNumber(), status, null));
                return StepDecision.gracefulComplete(Phase.REFUSED.label()).withCancelingSteps(FlagOverdueCheck.class);
            }
            if ("approved".equals(status)) {
                update(context, current.change(Phase.AWAITING_PICKUP, current.caseNumber(), status, null));
                return StepDecision.goTo(AwaitPickup.class, null).withCancelingSteps(FlagOverdueCheck.class);
            }
            if (!status.equals(current.checkStatus())) {
                update(context, current.change(current.phase(), current.caseNumber(), status, null));
            }
            return StepDecision.goTo(PollSecurityCheck.class, new PollRequest(current.caseNumber(), false));
        }
    }

    // dex:group group-id:overdue group-label:"Overdue check"
    // dex:explanation text:"Escalate an unresolved security check after three days."
    final class FlagOverdueCheck implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }
        @Override public StepOptions getStepOptions() { return withStateLock().build(); }

        @Override
        public Wait waitFor(Context context, Void input) {
            long remaining = Math.max(0, checkDeadline.get(context) - Instant.now().toEpochMilli());
            return Wait.until(Timer.byDuration(Duration.ofSeconds((remaining + 999) / 1000), "check-overdue"));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            State current = state.get(context);
            if (pastApplicationDeadline(context) || current.phase() != Phase.CHECKING) {
                return StepDecision.deadEnd();
            }
            update(context, current.change(Phase.CHECK_OVERDUE, current.caseNumber(), current.checkStatus(), null));
            return StepDecision.goTo(NotifyStaff.class, StaffNotice.CHECK_OVERDUE);
        }
    }

    // dex:group group-id:staff group-label:"Staff notice"
    // dex:explanation text:"Tell agency staff about a failed submission or an overdue check."
    final class NotifyStaff implements Step<StaffNotice> {
        @Override public Class<StaffNotice> getInputType() { return StaffNotice.class; }
        @Override public StepOptions getStepOptions() { return CLEANUP_OPTIONS; }

        @Override
        public StepDecision execute(Context context, StaffNotice notice) {
            services.notifyStaff(identity.get(context).applicationNumber(), notice.message);
            if (notice == StaffNotice.SUBMISSION_FAILED) {
                return StepDecision.gracefulComplete(Phase.SUBMISSION_FAILED.label());
            }
            return StepDecision.deadEnd();
        }
    }

    @RPC(lockAttributes = {"application-state"})
    public RPCResult<State> choosePickup(Context context, String slot) {
        State current = state.get(context);
        if (current.phase() == Phase.COMPLETED && slot.equals(current.pickupSlot())) {
            return RPCResult.of(current);
        }
        if (pastApplicationDeadline(context) || current.phase() != Phase.AWAITING_PICKUP) {
            return RPCResult.of(current);
        }
        State completed = current.change(Phase.COMPLETED, current.caseNumber(), current.checkStatus(), slot);
        update(context, completed);
        pickupChosen.publish(context, slot);
        return RPCResult.of(completed);
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to choose a pickup slot and finish the application."
    final class AwaitPickup implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(pickupChosen.forOne());
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            return StepDecision.gracefulComplete(Phase.COMPLETED.label());
        }
    }

    @Override
    @SuppressWarnings("unchecked")
    public StepDecision handleTimeout(Context context) {
        State current = state.get(context);
        if (current.phase().terminal()) {
            return StepDecision.deadEnd();
        }
        update(context, current.change(Phase.EXPIRED, current.caseNumber(), current.checkStatus(), null));
        return StepDecision.goToMany(
                StepMovement.of(WithdrawCase.class, current.caseNumber()),
                StepMovement.of(NotifyTraveler.class, null)).withCancelingSteps(
                SubmitApplication.class, RecordSubmissionFailure.class, PollSecurityCheck.class,
                ResumePolling.class, RecordSecurityCheck.class, FlagOverdueCheck.class, AwaitPickup.class);
    }

    // dex:group group-id:expiry group-label:"Expiration"
    // dex:explanation text:"Withdraw the consulate case for the expired application."
    final class WithdrawCase implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }
        @Override public StepOptions getStepOptions() { return CLEANUP_OPTIONS; }

        @Override
        public StepDecision execute(Context context, String caseNumber) {
            if (caseNumber != null) {
                services.withdraw(caseNumber);
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:expiry group-label:"Expiration"
    // dex:explanation text:"Tell the traveler that the application expired."
    final class NotifyTraveler implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }
        @Override public StepOptions getStepOptions() { return CLEANUP_OPTIONS; }

        @Override
        public StepDecision execute(Context context, Void input) {
            services.notifyTraveler(identity.get(context));
            return StepDecision.gracefulComplete(Phase.EXPIRED.label());
        }
    }
}
