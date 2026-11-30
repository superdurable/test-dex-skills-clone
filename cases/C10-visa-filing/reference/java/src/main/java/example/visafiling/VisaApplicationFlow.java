package example.visafiling;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RecoveryErrorInfo;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Stream;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;
import java.util.List;

/** Submit to the consulate, poll the security check, then take a passport pickup slot. */
public class VisaApplicationFlow implements Flow<VisaApplicationFlow.VisaApplication> {
    /** The legal limit for one application; the controller starts the Flow with it. */
    public static final Duration APPLICATION_DEADLINE = Duration.ofDays(14);

    // Keep STATUS_POLL_INTERVAL + PORTAL_CALL_TIMEOUT <= CHECK_HEARTBEAT_TIMEOUT - 10s.
    // The deadline watchdog's Timer enforces MAX_SECURITY_CHECK_WAIT from submission.
    private static final Duration STATUS_POLL_INTERVAL = Duration.ofSeconds(30);
    private static final Duration PORTAL_CALL_TIMEOUT = Duration.ofSeconds(10);
    private static final Duration CHECK_HEARTBEAT_TIMEOUT = Duration.ofMinutes(1);
    private static final Duration MAX_SECURITY_CHECK_WAIT = Duration.ofDays(3);
    private static final Duration LOOKUP_RETRY_MAX_INTERVAL = Duration.ofMinutes(10);

    public static final String SUBMISSION_FAILED = "submission failed";
    public static final String IN_SECURITY_CHECK = "in security check";
    public static final String CHECK_OVERDUE = "check overdue";
    public static final String REFUSED = "refused";
    public static final String AWAITING_PICKUP_SLOT = "awaiting pickup slot";
    public static final String PICKUP_SLOT_CHOSEN = "pickup slot chosen";
    public static final String COMPLETED = "completed";
    public static final String EXPIRED = "expired";

    /** One visa application filed for a traveler. */
    public record VisaApplication(String applicationNumber, String traveler, List<String> documents) {
    }

    /** Input of one polling call: the case and the check status already committed, if any. */
    public record CheckProgress(String caseNumber, SecurityCheckStatus committedStatus) {
    }

    public static final Attribute<VisaApplication> visaApplication =
            Attribute.define("visa-application", VisaApplication.class);
    public static final Attribute<String> applicationStatus =
            Attribute.define("application-status", String.class);
    public static final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public static final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public static final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);

    public static final Channel<PickupSlotChoice> pickupSlotChosen =
            Channel.define("PickupSlotChosen", PickupSlotChoice.class);
    // Published once the check is approved or refused, so the deadline watchdog stops waiting.
    public static final Channel<String> securityCheckFinished =
            Channel.define("SecurityCheckFinished", String.class);

    // Written only when the observed check status changes; check-status is the durable record.
    public static final Stream<CheckStatusChange> checkStatusChanges =
            Stream.define("CheckStatusChanges", CheckStatusChange.class, 1L << 20);

    private final FakeConsulatePortal portal;
    private final FakeNotificationService notifications;
    private final SubmitToConsulate submitToConsulate;
    private final RecordSubmissionFailed recordSubmissionFailed;
    private final AwaitSecurityCheck awaitSecurityCheck;
    private final RecordCheckStatus recordCheckStatus = new RecordCheckStatus();
    private final WatchSecurityCheckDeadline watchSecurityCheckDeadline;
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(final FakeConsulatePortal portal, final FakeNotificationService notifications) {
        this.portal = portal;
        this.notifications = notifications;
        this.submitToConsulate = new SubmitToConsulate(portal);
        this.recordSubmissionFailed = new RecordSubmissionFailed(notifications);
        this.awaitSecurityCheck = new AwaitSecurityCheck(portal);
        this.watchSecurityCheckDeadline = new WatchSecurityCheckDeadline(notifications);
    }

    @Override
    public StepList<VisaApplication> getSteps() {
        return StepList.startStep(submitToConsulate).otherSteps(
                recordSubmissionFailed,
                awaitSecurityCheck,
                recordCheckStatus,
                watchSecurityCheckDeadline,
                awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                visaApplication,
                applicationStatus,
                caseNumber,
                checkStatus,
                pickupSlot,
                pickupSlotChosen,
                securityCheckFinished,
                checkStatusChanges);
    }

    /** Records the traveler's pickup slot; only an approved application waiting for one accepts it. */
    @RPC(lockAttributes = {"application-status"})
    public void choosePickupSlot(final Context context, final PickupSlotChoice choice) {
        final String status = applicationStatus.get(context);
        if (!AWAITING_PICKUP_SLOT.equals(status)) {
            throw new ApplicationNotAwaitingPickupSlotException(status);
        }
        applicationStatus.set(context, PICKUP_SLOT_CHOSEN);
        pickupSlotChosen.publish(context, new PickupSlotChoice(choice.slotId().trim()));
    }

    /** The 14-day legal deadline: close as expired, withdraw any consulate case, tell the traveler. */
    @Override
    public StepDecision handleTimeout(final Context context) {
        final String consulateCaseNumber = caseNumber.get(context);
        if (consulateCaseNumber != null) {
            portal.withdrawCase(context.getFlowId() + "-withdraw", consulateCaseNumber, PORTAL_CALL_TIMEOUT);
        }
        // The controller writes visa-application when it starts the Flow.
        final VisaApplication application = visaApplication.get(context);
        notifications.notifyTraveler(
                context.getFlowId() + "-expired",
                application.traveler(),
                "application " + application.applicationNumber() + " expired after 14 days and was closed");
        applicationStatus.set(context, EXPIRED);
        return StepDecision.forceFail("the application was not finished within 14 days");
    }

    /** Thrown when a pickup slot is chosen while the application is not waiting for one. */
    public static final class ApplicationNotAwaitingPickupSlotException extends IllegalStateException {
        ApplicationNotAwaitingPickupSlotException(final String status) {
            super("the application is not waiting for a pickup slot (status: " + status + ")");
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal and store the case number."
    static final class SubmitToConsulate implements Step<VisaApplication> {
        private final FakeConsulatePortal portal;

        SubmitToConsulate(final FakeConsulatePortal portal) {
            this.portal = portal;
        }

        @Override
        public Class<VisaApplication> getInputType() {
            return VisaApplication.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(5))
                            .backoffCoefficient(2.0)
                            .maximumAttempts(5)
                            .build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(final Context context, final VisaApplication application) {
            final String submitted = portal.submitApplication(
                    context.getFlowId() + "-submit", application.applicationNumber(), PORTAL_CALL_TIMEOUT);
            caseNumber.set(context, submitted);
            applicationStatus.set(context, IN_SECURITY_CHECK);
            // The watchdog holds the 3-day bound, so polling may return after every change.
            return StepDecision.goToMany(
                    StepMovement.of(AwaitSecurityCheck.class, new CheckProgress(submitted, null)),
                    StepMovement.of(WatchSecurityCheckDeadline.class, submitted));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the portal refused all 5 submissions and notify staff."
    static final class RecordSubmissionFailed implements Step<VisaApplication> {
        private final FakeNotificationService notifications;

        RecordSubmissionFailed(final FakeNotificationService notifications) {
            this.notifications = notifications;
        }

        @Override
        public Class<VisaApplication> getInputType() {
            return VisaApplication.class;
        }

        @Override
        public StepDecision execute(final Context context, final VisaApplication application) {
            final RecoveryErrorInfo failure = context.getRecoveryError();
            final String detail = failure == null ? "unknown error" : failure.getDetail();
            applicationStatus.set(context, SUBMISSION_FAILED);
            notifications.notifyStaff(
                    context.getFlowId() + "-submission-failed",
                    "application " + application.applicationNumber() + " could not be submitted: " + detail);
            return StepDecision.forceFail("submission of application " + application.applicationNumber() + " failed");
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Look up the security check status until it differs from the committed status."
    static final class AwaitSecurityCheck implements Step<CheckProgress> {
        private final FakeConsulatePortal portal;

        AwaitSecurityCheck(final FakeConsulatePortal portal) {
            this.portal = portal;
        }

        @Override
        public Class<CheckProgress> getInputType() {
            return CheckProgress.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // Transient lookup errors retry until the watchdog's 3-day Timer decides; no lock is held.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(MAX_SECURITY_CHECK_WAIT)
                    .heartbeatTimeout(CHECK_HEARTBEAT_TIMEOUT)
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(10))
                            .backoffCoefficient(2.0)
                            .maximumInterval(LOOKUP_RETRY_MAX_INTERVAL)
                            .maximumAttempts(0)
                            .totalDuration(MAX_SECURITY_CHECK_WAIT)
                            .build())
                    .build();
        }

        @Override
        public StepDecision execute(final Context context, final CheckProgress progress) {
            // The checkpoint is the last streamed status. Resuming from the stored status can reduce repeated Stream messages after a retry.
            final SecurityCheckStatus streamedStatus = context.hasLastHeartbeatValue()
                    ? context.getLastHeartbeatValue(SecurityCheckStatus.class)
                    : progress.committedStatus();
            while (true) {
                final SecurityCheckStatus status =
                        portal.lookupCheckStatus(progress.caseNumber(), PORTAL_CALL_TIMEOUT);
                if (status != progress.committedStatus()) {
                    if (status != streamedStatus) {
                        checkStatusChanges.write(context, new CheckStatusChange(progress.caseNumber(), status));
                        context.recordHeartbeat(status);
                    }
                    return StepDecision.goTo(
                            RecordCheckStatus.class, new CheckStatusChange(progress.caseNumber(), status));
                }
                context.recordHeartbeat(streamedStatus);
                try {
                    Thread.sleep(STATUS_POLL_INTERVAL.toMillis());
                } catch (final InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Commit the changed check status, then finish the check or keep polling."
    static final class RecordCheckStatus implements Step<CheckStatusChange> {
        @Override
        public Class<CheckStatusChange> getInputType() {
            return CheckStatusChange.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(applicationStatus)).build();
        }

        @Override
        public StepDecision execute(final Context context, final CheckStatusChange change) {
            if (!IN_SECURITY_CHECK.equals(applicationStatus.get(context))) {
                // The watchdog already recorded the check as overdue.
                return StepDecision.deadEnd();
            }
            checkStatus.set(context, change.status().label());
            if (change.status() == SecurityCheckStatus.APPROVED) {
                applicationStatus.set(context, AWAITING_PICKUP_SLOT);
                securityCheckFinished.publish(context, change.status().label());
                return StepDecision.goTo(AwaitPickupSlot.class, change.caseNumber());
            }
            if (change.status() == SecurityCheckStatus.REFUSED) {
                applicationStatus.set(context, REFUSED);
                securityCheckFinished.publish(context, change.status().label());
                return StepDecision.gracefulComplete(REFUSED);
            }
            return StepDecision.goTo(
                    AwaitSecurityCheck.class, new CheckProgress(change.caseNumber(), change.status()));
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Record the check as overdue and notify staff if it has not finished 3 days after submission."
    static final class WatchSecurityCheckDeadline implements Step<String> {
        private final FakeNotificationService notifications;

        WatchSecurityCheckDeadline(final FakeNotificationService notifications) {
            this.notifications = notifications;
        }

        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(applicationStatus)).build();
        }

        @Override
        public Wait waitFor(final Context context, final String consulateCaseNumber) {
            return Wait.anyOf(Timer.byDuration(MAX_SECURITY_CHECK_WAIT), securityCheckFinished.forOne());
        }

        @Override
        public StepDecision execute(final Context context, final String consulateCaseNumber) {
            // A Timer that ties with a finished check finds the status already changed.
            if (!context.hasTimerFired() || !IN_SECURITY_CHECK.equals(applicationStatus.get(context))) {
                return StepDecision.deadEnd();
            }
            applicationStatus.set(context, CHECK_OVERDUE);
            notifications.notifyStaff(
                    context.getFlowId() + "-check-overdue",
                    "the security check of case " + consulateCaseNumber + " did not finish within 3 days");
            return StepDecision.forceFail("security check of case " + consulateCaseNumber + " is overdue");
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler's pickup slot and complete the application."
    static final class AwaitPickupSlot implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(final Context context, final String consulateCaseNumber) {
            return Wait.until(pickupSlotChosen.forOne());
        }

        @Override
        public StepDecision execute(final Context context, final String consulateCaseNumber) {
            final PickupSlotChoice choice = pickupSlotChosen.getConditionResults(context).get(0);
            pickupSlot.set(context, choice.slotId());
            applicationStatus.set(context, COMPLETED);
            return StepDecision.gracefulComplete(COMPLETED);
        }
    }
}
