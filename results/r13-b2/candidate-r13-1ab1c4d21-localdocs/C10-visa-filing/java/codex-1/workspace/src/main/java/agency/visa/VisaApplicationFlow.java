package agency.visa;

import com.fasterxml.jackson.annotation.JsonValue;
import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.time.Duration;
import java.time.Instant;
import java.util.List;

public class VisaApplicationFlow implements Flow<VisaApplicationFlow.Application> {
    static final Duration APPLICATION_LIMIT = Duration.ofDays(14);
    static final Duration CHECK_LIMIT = Duration.ofDays(3);

    public record Application(String applicationNumber, String traveler, List<String> documents) {
        public Application {
            requireText(applicationNumber, "applicationNumber");
            requireText(traveler, "traveler");
            documents = documents == null ? List.of() : List.copyOf(documents);
        }
    }

    public record Applicant(String applicationNumber, String traveler) {}
    public record PickupRequest(String slot) {}
    public record PickupResult(boolean accepted, String reason) {}

    public enum Status {
        SUBMITTING("submitting", false),
        SUBMISSION_FAILED("submission failed", true),
        CHECKING("checking", false),
        CHECK_OVERDUE("check overdue", false),
        REFUSED("refused", true),
        AWAITING_PICKUP_SLOT("awaiting pickup slot", false),
        COMPLETED("completed", true),
        EXPIRED("expired", true);

        private final String label;
        final boolean terminal;

        Status(String label, boolean terminal) {
            this.label = label;
            this.terminal = terminal;
        }

        @JsonValue
        public String label() {
            return label;
        }
    }

    public enum CheckStatus {
        RECEIVED("received"), IN_REVIEW("in review"), APPROVED("approved"), REFUSED("refused");

        private final String label;

        CheckStatus(String label) {
            this.label = label;
        }

        @JsonValue
        public String label() {
            return label;
        }
    }

    public enum StaffNotice {
        SUBMISSION_FAILED("Submission failed after five attempts."),
        CHECK_OVERDUE("The consulate security check is overdue after three days.");

        final String message;

        StaffNotice(String message) {
            this.message = message;
        }
    }

    public record CheckObservation(CheckStatus status, long observedAt) {}

    public final Attribute<Applicant> applicant = Attribute.define("applicant", Applicant.class);
    public final Attribute<Status> status = Attribute.define("status", Status.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<CheckStatus> checkStatus = Attribute.define("check-status", CheckStatus.class);
    public final Attribute<Long> checkDeadline = Attribute.define("check-deadline", Long.class);
    public final Attribute<Boolean> checkOverdue = Attribute.define("check-overdue", Boolean.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);

    private final ConsulateServices services;
    private final Duration pollInterval;
    private final Duration checkLimit;
    private final Duration applicationLimit;

    private final SubmitApplication submitApplication = new SubmitApplication();
    private final RecordSubmissionFailure recordSubmissionFailure = new RecordSubmissionFailure();
    private final PollSecurityCheck pollSecurityCheck = new PollSecurityCheck();
    private final RecordCheckStatus recordCheckStatus = new RecordCheckStatus();
    private final EscalateOverdue escalateOverdue = new EscalateOverdue();
    private final NotifyStaff notifyStaff = new NotifyStaff();
    private final FinishPickup finishPickup = new FinishPickup();
    private final WithdrawCase withdrawCase = new WithdrawCase();
    private final NotifyTraveler notifyTraveler = new NotifyTraveler();

    VisaApplicationFlow(ConsulateServices services, Duration pollInterval,
                        Duration checkLimit, Duration applicationLimit) {
        this.services = services;
        this.pollInterval = positive(pollInterval);
        this.checkLimit = positive(checkLimit);
        this.applicationLimit = positive(applicationLimit);
    }

    Duration applicationLimit() {
        return applicationLimit;
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(submitApplication).otherSteps(recordSubmissionFailure, pollSecurityCheck,
                recordCheckStatus, escalateOverdue, notifyStaff, finishPickup, withdrawCase, notifyTraveler);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(applicant, status, caseNumber, checkStatus, checkDeadline, checkOverdue,
                pickupSlot, revision);
    }

    @RPC(lockAttributes = "status")
    public RPCResult<PickupResult> choosePickupSlot(Context context, PickupRequest request) {
        if (request == null || request.slot() == null || request.slot().isBlank()) {
            return RPCResult.of(new PickupResult(false, "slot is required"));
        }
        if (status.get(context) == Status.COMPLETED && request.slot().equals(pickupSlot.get(context))) {
            return RPCResult.of(new PickupResult(true, null));
        }
        if (pastApplicationDeadline(context) || status.get(context) != Status.AWAITING_PICKUP_SLOT) {
            return RPCResult.of(new PickupResult(false, "The application is not awaiting a pickup slot"));
        }

        pickupSlot.set(context, request.slot());
        status.set(context, Status.COMPLETED);
        markChanged(context);
        return RPCResult.of(new PickupResult(true, null), StepMovement.of(FinishPickup.class, null));
    }

    @Override
    @SuppressWarnings("unchecked")
    public StepDecision handleTimeout(Context context) {
        if (status.get(context).terminal) {
            return StepDecision.deadEnd();
        }

        status.set(context, Status.EXPIRED);
        markChanged(context);
        return StepDecision.goToMany(StepMovement.of(WithdrawCase.class, null),
                        StepMovement.of(NotifyTraveler.class, null))
                .withCancelingSteps(SubmitApplication.class, RecordSubmissionFailure.class,
                        PollSecurityCheck.class, RecordCheckStatus.class, EscalateOverdue.class);
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit with the application number as a stable reference and save the returned case number."
    final class SubmitApplication implements Step<Application> {
        @Override
        public Class<Application> getInputType() {
            return Application.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // Expiry takes this lock too, so it can see a case returned by an in-flight submission.
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(caseNumber))
                    .executeMethodTimeout(Duration.ofSeconds(12))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, Application input) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            try {
                caseNumber.set(context, services.submit(input));
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }

            checkDeadline.set(context, Instant.now().plus(checkLimit).toEpochMilli());
            status.set(context, Status.CHECKING);
            markChanged(context);
            return StepDecision.goToMany(StepMovement.of(PollSecurityCheck.class, 0L),
                    StepMovement.of(EscalateOverdue.class, null));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the submission attempt budget is exhausted and schedule a staff notice."
    final class RecordSubmissionFailure implements Step<Application> {
        @Override
        public Class<Application> getInputType() {
            return Application.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stateWriteOptions();
        }

        @Override
        public StepDecision execute(Context context, Application input) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            status.set(context, Status.SUBMISSION_FAILED);
            markChanged(context);
            return StepDecision.goTo(NotifyStaff.class, StaffNotice.SUBMISSION_FAILED);
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Wait on a durable timer and fetch the latest security check status from the portal."
    final class PollSecurityCheck implements Step<Long> {
        @Override
        public Class<Long> getInputType() {
            return Long.class;
        }

        @Override
        public Wait waitFor(Context context, Long nextPollAt) {
            return Wait.until(Timer.byDuration(until(nextPollAt), "security-check-poll"));
        }

        @Override
        public StepDecision execute(Context context, Long nextPollAt) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            CheckStatus observation;
            try {
                observation = services.check(caseNumber.get(context));
            } catch (IOException unavailable) {
                if (context.isCancellationRequested() || Thread.currentThread().isInterrupted()) {
                    return StepDecision.deadEnd();
                }
                System.err.println("Security check lookup failed for " + context.getFlowId() + ", will poll again");
                return StepDecision.goTo(PollSecurityCheck.class, nextPollAt());
            }
            return StepDecision.goTo(RecordCheckStatus.class,
                    new CheckObservation(observation, System.currentTimeMillis()));
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Commit the latest status, escalate an overdue check, or route the consulate's decision."
    final class RecordCheckStatus implements Step<CheckObservation> {
        @Override
        public Class<CheckObservation> getInputType() {
            return CheckObservation.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return stateWriteOptions();
        }

        @Override
        @SuppressWarnings("unchecked")
        public StepDecision execute(Context context, CheckObservation observation) {
            if (pastApplicationDeadline(context)) {
                return StepDecision.deadEnd();
            }
            CheckStatus latest = observation.status();
            boolean finished = latest == CheckStatus.APPROVED || latest == CheckStatus.REFUSED;
            if (finished && status.get(context) == Status.CHECKING
                    && observation.observedAt() >= checkDeadline.get(context)) {
                markOverdue(context);
                return StepDecision.goToMany(StepMovement.of(NotifyStaff.class, StaffNotice.CHECK_OVERDUE),
                        StepMovement.of(RecordCheckStatus.class, observation));
            }

            if (latest != checkStatus.get(context)) {
                checkStatus.set(context, latest);
                markChanged(context);
            }
            if (latest == CheckStatus.REFUSED) {
                status.set(context, Status.REFUSED);
                return StepDecision.gracefulComplete(null).withCancelingSteps(EscalateOverdue.class);
            }
            if (latest == CheckStatus.APPROVED) {
                status.set(context, Status.AWAITING_PICKUP_SLOT);
                return StepDecision.deadEnd().withCancelingSteps(EscalateOverdue.class);
            }
            return StepDecision.goTo(PollSecurityCheck.class, nextPollAt());
        }
    }

    // dex:group group-id:check-deadline group-label:"Security check deadline"
    // dex:explanation text:"Escalate a pending check at the three-day deadline independently of the polling step."
    final class EscalateOverdue implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(until(checkDeadline.get(context)), "security-check-deadline"));
        }

        @Override
        public StepOptions getStepOptions() {
            return stateWriteOptions();
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            if (pastApplicationDeadline(context) || status.get(context) != Status.CHECKING) {
                return StepDecision.deadEnd();
            }
            markOverdue(context);
            return StepDecision.goTo(NotifyStaff.class, StaffNotice.CHECK_OVERDUE);
        }
    }

    // dex:group group-id:staff-notice group-label:"Staff notification"
    // dex:explanation text:"Send staff the notice for a failed submission or an overdue security check."
    final class NotifyStaff implements Step<StaffNotice> {
        @Override
        public Class<StaffNotice> getInputType() {
            return StaffNotice.class;
        }

        @Override
        public StepDecision execute(Context context, StaffNotice notice) {
            try {
                services.notifyStaff(applicant.get(context), notice.message, effectKey(context, notice.name()));
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }
            if (notice == StaffNotice.SUBMISSION_FAILED) {
                return StepDecision.gracefulComplete(null);
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:pickup group-label:"Pickup"
    // dex:explanation text:"Complete the Flow after the chosen pickup slot is committed."
    final class FinishPickup implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            return StepDecision.gracefulComplete(null);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Withdraw the expired application at the consulate if a case number was issued."
    final class WithdrawCase implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            String consulateCase = caseNumber.get(context);
            if (consulateCase != null) {
                try {
                    services.withdraw(consulateCase, effectKey(context, "withdraw"));
                } catch (IOException failure) {
                    throw new UncheckedIOException(failure);
                }
            }
            return StepDecision.gracefulComplete(null);
        }
    }

    // dex:group group-id:traveler-notice group-label:"Traveler notification"
    // dex:explanation text:"Notify the traveler that the application expired."
    final class NotifyTraveler implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            try {
                services.notifyTraveler(applicant.get(context), "Your visa application expired.",
                        effectKey(context, "expired"));
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }
            return StepDecision.gracefulComplete(null);
        }
    }

    private StepOptions stateWriteOptions() {
        return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(status)).build();
    }

    private boolean pastApplicationDeadline(Context context) {
        return !Instant.now().isBefore(context.getFlowStartedAt().plus(applicationLimit));
    }

    private long nextPollAt() {
        return System.currentTimeMillis() + pollInterval.toMillis();
    }

    private static Duration until(long epochMillis) {
        // The SDK sends whole seconds. Round up so the deadline cannot fire early.
        long remainingMillis = Math.max(0, epochMillis - System.currentTimeMillis());
        return Duration.ofSeconds((remainingMillis + 999) / 1_000);
    }

    private void markOverdue(Context context) {
        checkOverdue.set(context, true);
        status.set(context, Status.CHECK_OVERDUE);
        markChanged(context);
    }

    private void markChanged(Context context) {
        revision.set(context, revision.get(context) + 1);
    }

    private static String effectKey(Context context, String effect) {
        return context.getFlowId() + "/" + effect;
    }

    private static Duration positive(Duration value) {
        if (value.getSeconds() < 1) {
            throw new IllegalArgumentException("Durations must be at least one second");
        }
        return value;
    }

    private static void requireText(String value, String name) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(name + " is required");
        }
    }
}
