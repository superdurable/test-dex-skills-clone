package visa;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowTimeoutHandlerOptions;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepDurability;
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
    private static final System.Logger LOG = System.getLogger(VisaApplicationFlow.class.getName());
    private static final Duration SUBMISSION_RETRY = Duration.ofSeconds(2);

    record Timing(Duration lifetime, Duration checkWindow, Duration pollInterval) {
        static final Timing PRODUCTION = new Timing(Duration.ofDays(14), Duration.ofDays(3), Duration.ofMinutes(1));
    }

    public record Application(String applicationNumber, String traveler, List<String> documents) {
        public Application {
            requireText(applicationNumber, "applicationNumber");
            requireText(traveler, "traveler");
            if (documents != null && documents.stream().anyMatch(document -> document == null || document.isBlank())) {
                throw new IllegalArgumentException("documents must contain nonblank strings");
            }
            documents = documents == null ? List.of() : List.copyOf(documents);
        }
    }

    public enum PickupResult { ACCEPTED, NOT_APPROVED, DEADLINE_PASSED, SLOT_ALREADY_SELECTED }

    public static final class State {
        public long revision;
        public String status = "submitting";
        public String caseNumber;
        public String checkStatus;
        public String checkDeadline;
        public String checkOverdueAt;
        public String pickupSlot;
        public String expiresAt;
        public int submissionRefusals;
        public boolean withdrawalConfirmed;
        public boolean finished;
    }

    public final Attribute<State> state = Attribute.define("state", State.class);
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);
    private final Attribute<Application> application = Attribute.define("application", Application.class);
    private final Attribute<Boolean> submissionUnresolved = Attribute.define("submission-unresolved", Boolean.class);

    private final Services services;
    private final Timing timing;
    private final SubmitApplication submit = new SubmitApplication();
    private final PollSecurityCheck poll = new PollSecurityCheck();
    private final AlertStaff alert = new AlertStaff();
    private final FinishPickup finishPickup = new FinishPickup();
    private final WithdrawCase withdraw = new WithdrawCase();
    private final NotifyExpiration notifyExpiration = new NotifyExpiration();

    VisaApplicationFlow(Services services, Timing timing) {
        this.services = services;
        this.timing = timing;
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(submit).otherSteps(poll, alert, finishPickup, withdraw, notifyExpiration);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(state, revision, application, submissionUnresolved);
    }

    StartFlowOptions startOptions(Application input, String requestId) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .timeout(timing.lifetime())
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .durability(StepDurability.SYNC)
                        .addLock(AttributeLock.of(submissionUnresolved))
                        .addLock(AttributeLock.of(state))
                        .build())
                .addAttribute(application, input)
                .addAttribute(state, new State())
                .addAttribute(revision, 0L)
                .build();
    }

    @RPC(lockAttributes = {"state"})
    public RPCResult<PickupResult> selectPickup(Context context, String slot) {
        requireText(slot, "slot");
        State current = state.get(context);
        if (current.pickupSlot != null) {
            return RPCResult.of(current.pickupSlot.equals(slot) ? PickupResult.ACCEPTED : PickupResult.SLOT_ALREADY_SELECTED);
        }
        if (deadlineReached(context)) {
            return RPCResult.of(PickupResult.DEADLINE_PASSED);
        }
        if (!"awaiting pickup".equals(current.status)) {
            return RPCResult.of(PickupResult.NOT_APPROVED);
        }
        current.pickupSlot = slot;
        current.status = "completed";
        current.finished = true;
        save(context, current);
        return RPCResult.of(PickupResult.ACCEPTED, StepMovement.of(FinishPickup.class, null));
    }

    @Override
    public StepDecision handleTimeout(Context context) {
        State current = state.get(context);
        if (current.finished) {
            return StepDecision.deadEnd();
        }
        current.status = "expired";
        current.expiresAt = expiresAt(context).toString();
        save(context, current);
        return StepDecision.goTo(WithdrawCase.class, null)
                .withCancelingSteps(SubmitApplication.class, PollSecurityCheck.class, AlertStaff.class);
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit with a stable reference and count explicit portal refusals."
    final class SubmitApplication implements Step<Application> {
        @Override public Class<Application> getInputType() { return Application.class; }

        @Override public StepOptions getStepOptions() { return portalOptions(); }

        @Override
        public Wait waitFor(Context context, Application input) {
            State current = state.get(context);
            if (current.submissionRefusals == 0 && !Boolean.TRUE.equals(submissionUnresolved.get(context))) {
                return Wait.skipImmediately();
            }
            return Wait.until(Timer.byDuration(SUBMISSION_RETRY, "retry-submission"));
        }

        @Override
        public StepDecision execute(Context context, Application input) {
            if (deadlineReached(context)) {
                return StepDecision.deadEnd();
            }
            State current = state.get(context);
            String caseNumber;
            try {
                caseNumber = services.submit(input, context.getFlowId());
            } catch (IOException failure) {
                submissionUnresolved.set(context, true);
                logRetry(context, failure);
                return StepDecision.goTo(SubmitApplication.class, input);
            }
            submissionUnresolved.set(context, false);
            if (caseNumber != null) {
                current.caseNumber = caseNumber;
                current.status = "security check";
                current.checkStatus = "received";
                current.checkDeadline = Instant.now().plus(timing.checkWindow()).toString();
                save(context, current);
                return StepDecision.goTo(PollSecurityCheck.class, true);
            }
            current.submissionRefusals++;
            if (current.submissionRefusals == 5 && !deadlineReached(context)) {
                current.status = "submission failed";
                current.finished = true;
                save(context, current);
                return StepDecision.goTo(AlertStaff.class, "submission failed");
            }
            save(context, current);
            return StepDecision.goTo(SubmitApplication.class, input);
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Poll the portal, record the latest result, and flag a check still open after three days."
    final class PollSecurityCheck implements Step<Boolean> {
        @Override public Class<Boolean> getInputType() { return Boolean.class; }

        @Override public StepOptions getStepOptions() { return portalOptions(); }

        @Override
        public Wait waitFor(Context context, Boolean immediate) {
            if (immediate) {
                return Wait.skipImmediately();
            }
            State current = state.get(context);
            long seconds = timing.pollInterval().toSeconds();
            if (current.checkOverdueAt == null) {
                Duration remaining = Duration.between(Instant.now(), Instant.parse(current.checkDeadline));
                if (remaining.isNegative() || remaining.isZero()) {
                    return Wait.skipImmediately();
                }
                long roundedUp = remaining.toSeconds() + (remaining.getNano() == 0 ? 0 : 1);
                seconds = Math.min(seconds, roundedUp);
            }
            return Wait.until(Timer.byDuration(Duration.ofSeconds(seconds), "poll-security-check"));
        }

        @Override
        public StepDecision execute(Context context, Boolean immediate) {
            if (deadlineReached(context)) {
                return StepDecision.deadEnd();
            }
            State current = state.get(context);
            String observed = current.checkStatus;
            try {
                observed = services.check(current.caseNumber);
            } catch (IOException failure) {
                logRetry(context, failure);
            }
            if (deadlineReached(context)) {
                return StepDecision.deadEnd();
            }
            boolean changed = !observed.equals(current.checkStatus);
            current.checkStatus = observed;
            switch (observed) {
                case "approved" -> {
                    current.status = "awaiting pickup";
                    save(context, current);
                    return StepDecision.deadEnd();
                }
                case "refused" -> {
                    current.status = "refused";
                    current.finished = true;
                    save(context, current);
                    return StepDecision.forceComplete(current.status);
                }
                default -> {
                    if (current.checkOverdueAt == null && !Instant.now().isBefore(Instant.parse(current.checkDeadline))) {
                        current.status = "check overdue";
                        current.checkOverdueAt = Instant.now().toString();
                        save(context, current);
                        return StepDecision.goTo(AlertStaff.class, "check overdue");
                    }
                    if (changed) {
                        save(context, current);
                    }
                    return StepDecision.goTo(PollSecurityCheck.class, false);
                }
            }
        }
    }

    // dex:group group-id:staff-notices group-label:"Staff notices"
    // dex:explanation text:"Tell agency staff about a failed submission or a check that went overdue."
    final class AlertStaff implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepDecision execute(Context context, String reason) {
            try {
                services.notifyStaff(application.get(context), "Visa application " + reason + ".",
                        context.getFlowId() + "-" + reason.replace(' ', '-'));
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }
            if ("check overdue".equals(reason)) {
                return StepDecision.goTo(PollSecurityCheck.class, false);
            }
            return StepDecision.forceComplete(reason);
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Close the application after the traveler selects a pickup slot."
    final class FinishPickup implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            return StepDecision.forceComplete("completed");
        }
    }

    // dex:group group-id:expiration group-label:"Expiration"
    // dex:explanation text:"Withdraw the existing case, reconciling an uncertain submission using its original reference."
    final class WithdrawCase implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            State current = state.get(context);
            String caseNumber = current.caseNumber;
            try {
                if (caseNumber == null && Boolean.TRUE.equals(submissionUnresolved.get(context))) {
                    caseNumber = services.submit(application.get(context), context.getFlowId());
                }
                if (caseNumber != null) {
                    services.withdraw(caseNumber, context.getFlowId());
                }
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }
            if (caseNumber != null) {
                current.caseNumber = caseNumber;
                current.withdrawalConfirmed = true;
                save(context, current);
            }
            return StepDecision.goTo(NotifyExpiration.class, null);
        }
    }

    // dex:group group-id:expiration group-label:"Expiration"
    // dex:explanation text:"Notify the traveler that the application expired and close the run."
    final class NotifyExpiration implements Step<Void> {
        @Override public Class<Void> getInputType() { return Void.class; }

        @Override
        public StepDecision execute(Context context, Void input) {
            try {
                services.notifyTraveler(application.get(context), "Your visa application expired.",
                        context.getFlowId() + "-expiration");
            } catch (IOException failure) {
                throw new UncheckedIOException(failure);
            }
            State current = state.get(context);
            current.finished = true;
            save(context, current);
            return StepDecision.forceComplete("expired");
        }
    }

    // The timeout serializes with portal work and with pickup admission.
    // Pickup itself only becomes eligible after polling has exited.
    private StepOptions portalOptions() {
        return StepOptions.newBuilder()
                .addExecuteLock(AttributeLock.of(submissionUnresolved))
                .executeDurability(StepDurability.SYNC)
                .executeMethodTimeout(Duration.ofSeconds(12))
                .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3)
                        .totalDuration(Duration.ofSeconds(30)).build())
                .build();
    }

    private void save(Context context, State current) {
        current.revision = revision.get(context) + 1;
        state.set(context, current);
        revision.set(context, current.revision);
    }

    private Instant expiresAt(Context context) {
        return context.getFlowStartedAt().plus(timing.lifetime());
    }

    private boolean deadlineReached(Context context) {
        return !Instant.now().isBefore(expiresAt(context));
    }

    static void requireText(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be a nonblank string");
        }
    }

    private static void logRetry(Context context, IOException failure) {
        LOG.log(System.Logger.Level.WARNING, "{0}/{1} {2}: {3}", context.getFlowId(), context.getRunId(),
                context.getStepExecutionId(), failure.getClass().getSimpleName());
    }
}
