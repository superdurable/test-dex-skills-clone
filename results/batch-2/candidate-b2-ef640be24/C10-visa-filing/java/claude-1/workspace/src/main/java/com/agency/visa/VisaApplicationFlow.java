package com.agency.visa;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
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
import io.superdurable.dex.Stream;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;

import java.time.Duration;
import java.util.List;

/**
 * One visa application, from submission to the consulate through the security check to the
 * passport pickup slot. The Flow timeout (14 days, set by the controller at start) closes
 * whatever is still running as "expired".
 */
public class VisaApplicationFlow implements Flow<VisaApplicationFlow.VisaApplicationRequest> {
    /** Start input: the business facts of one visa application. */
    public record VisaApplicationRequest(String applicationNumber, Traveler traveler, List<String> documents) {
    }

    public record Traveler(String name, String email) {
    }

    /** Legal limit for the whole application. The controller passes it as the Flow timeout. */
    public static final Duration APPLICATION_DEADLINE = Duration.ofDays(14);

    private static final Duration SUBMIT_CALL_TIMEOUT = Duration.ofSeconds(20);
    private static final int SUBMIT_ATTEMPTS = 5;
    private static final Duration CHECK_DEADLINE = Duration.ofDays(3);
    // POLL_INTERVAL + LOOKUP_CALL_TIMEOUT must stay <= heartbeat timeout (1 minute) - 10s.
    private static final Duration POLL_INTERVAL = Duration.ofSeconds(30);
    private static final Duration LOOKUP_CALL_TIMEOUT = Duration.ofSeconds(10);
    private static final Duration WITHDRAW_CALL_TIMEOUT = Duration.ofSeconds(20);

    // Lifecycle status values of "application-status".
    public static final String SUBMITTED = "SUBMITTED";
    public static final String SUBMISSION_FAILED = "SUBMISSION_FAILED";
    public static final String CHECK_OVERDUE = "CHECK_OVERDUE";
    public static final String REFUSED = "REFUSED";
    public static final String APPROVED = "APPROVED";
    public static final String PICKUP_SLOT_REQUESTED = "PICKUP_SLOT_REQUESTED";
    public static final String PICKUP_SCHEDULED = "PICKUP_SCHEDULED";
    public static final String EXPIRED = "EXPIRED";

    public final Attribute<String> applicationStatus = Attribute.define("application-status", String.class);
    public final Attribute<CheckStatus> checkStatus = Attribute.define("check-status", CheckStatus.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    /** Set from the start request so the timeout handler can reach the traveler. */
    public final Attribute<Traveler> traveler = Attribute.define("traveler", Traveler.class);
    public final Channel<String> pickupSlotChoices = Channel.define("pickup-slot-choices", String.class);
    /** Every change of the check status, for live watchers. The Attribute holds the current value. */
    public final Stream<CheckStatus> checkStatusChanges =
            Stream.define("check-status-changes", CheckStatus.class, 1L << 20);

    private final ConsulatePortal portal;
    private final Notifications notifications;

    private final SubmitApplication submitApplication = new SubmitApplication();
    private final RecordSubmissionFailure recordSubmissionFailure = new RecordSubmissionFailure();
    private final PollSecurityCheck pollSecurityCheck = new PollSecurityCheck();
    private final CheckDeadline checkDeadline = new CheckDeadline();
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(ConsulatePortal portal, Notifications notifications) {
        this.portal = portal;
        this.notifications = notifications;
    }

    @Override
    public StepList<VisaApplicationRequest> getSteps() {
        return StepList.startStep(submitApplication)
                .otherSteps(recordSubmissionFailure, pollSecurityCheck, checkDeadline, awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(applicationStatus, checkStatus, caseNumber, pickupSlot, traveler,
                pickupSlotChoices, checkStatusChanges);
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal and start the security check."
    final class SubmitApplication implements Step<VisaApplicationRequest> {
        @Override
        public Class<VisaApplicationRequest> getInputType() {
            return VisaApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(SUBMIT_CALL_TIMEOUT.plusSeconds(10))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(2))
                            .backoffCoefficient(2.0)
                            .maximumAttempts(SUBMIT_ATTEMPTS)
                            .build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, VisaApplicationRequest request) {
            // The Flow ID is the portal reference, so every retry is the same submission.
            String number = portal.submitApplication(context.getFlowId(), request, SUBMIT_CALL_TIMEOUT);
            caseNumber.set(context, number);
            applicationStatus.set(context, SUBMITTED);
            return StepDecision.goToMany(
                    StepMovement.of(PollSecurityCheck.class, new PollInput(number, null)),
                    StepMovement.of(CheckDeadline.class, number));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the portal refused the submission after all tries and notify staff."
    final class RecordSubmissionFailure implements Step<VisaApplicationRequest> {
        @Override
        public Class<VisaApplicationRequest> getInputType() {
            return VisaApplicationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, VisaApplicationRequest request) {
            applicationStatus.set(context, SUBMISSION_FAILED);
            notifications.notifyStaff(context.getFlowId() + "-submission-failed",
                    "Submission failed for application " + request.applicationNumber());
            return StepDecision.forceComplete(SUBMISSION_FAILED);
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Poll the portal until the check status changes, record the change, and continue or finish."
    final class PollSecurityCheck implements Step<PollInput> {
        @Override
        public Class<PollInput> getInputType() {
            return PollInput.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(CHECK_DEADLINE.plusHours(1))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(5))
                            .backoffCoefficient(2.0)
                            .maximumAttempts(5)
                            .build())
                    // No lock: this Step runs for hours and writes application-status only when it
                    // approves, before the pickup RPC is accepted. A lock would block that RPC.
                    .build();
        }

        @Override
        public StepDecision execute(Context context, PollInput input) {
            CheckStatus current;
            while (true) {
                if (context.isCancellationRequested()) {
                    return StepDecision.deadEnd();
                }
                current = portal.lookupCheckStatus(input.caseNumber(), LOOKUP_CALL_TIMEOUT);
                if (current != input.lastReported()) {
                    break;
                }
                context.recordHeartbeat(current);
                try {
                    Thread.sleep(POLL_INTERVAL.toMillis());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return StepDecision.deadEnd();
                }
            }
            // One commit per change: the current value and the change notice land together.
            checkStatus.set(context, current);
            checkStatusChanges.write(context, current);
            switch (current) {
                case APPROVED:
                    applicationStatus.set(context, APPROVED);
                    return StepDecision.goTo(AwaitPickupSlot.class, input.caseNumber())
                            .withCancelingSteps(CheckDeadline.class);
                case REFUSED:
                    applicationStatus.set(context, REFUSED);
                    return StepDecision.forceComplete(REFUSED);
                default:
                    return StepDecision.goTo(PollSecurityCheck.class, new PollInput(input.caseNumber(), current));
            }
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Record the check as overdue after 3 days and notify staff."
    final class CheckDeadline implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String caseNumberInput) {
            return Wait.until(Timer.byDuration(CHECK_DEADLINE));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(applicationStatus))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String caseNumberInput) {
            applicationStatus.set(context, CHECK_OVERDUE);
            notifications.notifyStaff(context.getFlowId() + "-check-overdue",
                    "Security check overdue for case " + caseNumberInput);
            return StepDecision.forceComplete(CHECK_OVERDUE);
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to pick a passport pickup slot and record it."
    final class AwaitPickupSlot implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String caseNumberInput) {
            return Wait.until(pickupSlotChoices.forOne());
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(applicationStatus))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String caseNumberInput) {
            List<String> choices = pickupSlotChoices.getConditionResults(context);
            pickupSlot.set(context, choices.get(0));
            applicationStatus.set(context, PICKUP_SCHEDULED);
            return StepDecision.forceComplete(PICKUP_SCHEDULED);
        }
    }

    /** Traveler action: choose the passport pickup slot. Accepted once, and only after approval. */
    @RPC(lockAttributes = {"application-status"})
    public RPCResult<PickupSlotOutcome> choosePickupSlot(Context context, String slot) {
        if (!APPROVED.equals(applicationStatus.get(context)) || slot == null || slot.isBlank()) {
            return RPCResult.of(PickupSlotOutcome.NOT_AWAITING_SLOT);
        }
        applicationStatus.set(context, PICKUP_SLOT_REQUESTED);
        pickupSlotChoices.publish(context, slot);
        return RPCResult.of(PickupSlotOutcome.ACCEPTED);
    }

    /**
     * The 14 days are up and something is still going, including the security check: close as
     * expired, withdraw the consulate case, and tell the traveler. Both effects are keyed so a
     * retry repeats neither.
     */
    @Override
    public StepDecision handleTimeout(Context context) {
        // Withdraw by our own reference: it works even if the case number was never recorded.
        portal.withdrawCase(context.getFlowId(), WITHDRAW_CALL_TIMEOUT);
        applicationStatus.set(context, EXPIRED);
        notifications.notifyTraveler(context.getFlowId() + "-expired", traveler.get(context),
                "Your visa application expired and the consulate case was withdrawn.");
        return StepDecision.forceComplete(EXPIRED);
    }
}
