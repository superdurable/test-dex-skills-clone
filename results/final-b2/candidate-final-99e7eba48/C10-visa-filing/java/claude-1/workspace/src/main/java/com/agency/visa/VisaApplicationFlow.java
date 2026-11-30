package com.agency.visa;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * One visa application, from submission to the consulate through the security check to the
 * passport pickup slot. The Flow timeout is the 14 day legal limit.
 */
public class VisaApplicationFlow implements Flow<VisaApplicationFlow.ApplicationRequest> {
    public static final Duration LEGAL_LIMIT = Duration.ofDays(14);
    public static final Duration CHECK_LIMIT = Duration.ofDays(3);
    private static final Duration POLL_INTERVAL = Duration.ofSeconds(10);

    public static final String SUBMITTING = "submitting";
    public static final String CHECK_IN_PROGRESS = "security check in progress";
    public static final String AWAITING_SLOT = "awaiting pickup slot";
    public static final String COMPLETED = "completed";
    public static final String SUBMISSION_FAILED = "submission failed";
    public static final String CHECK_OVERDUE = "check overdue";
    public static final String REFUSED = "refused";
    public static final String EXPIRED = "expired";

    public record Traveler(String name, String email) {}

    public record Document(String type, String fileName) {}

    public record ApplicationRequest(String applicationNumber, Traveler traveler, List<Document> documents) {}

    public record ApplicationOutcome(String status, String caseNumber, String pickupSlot) {}

    // dex:indexed-attribute attribute-key:application-status index-key:keyword1 index-type:keyword value-type:string description:"Application status"
    public final Attribute<String> applicationStatus = Attribute.define(
            "application-status", String.class, new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    /** Latest consulate check status: received, in review, approved, or refused. */
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Attribute<Traveler> traveler = Attribute.define("traveler", Traveler.class);
    /** Every change of the check status, best effort. The Attribute is the durable record. */
    public final Stream<String> checkStatusChanges = Stream.define("check-status-changes", String.class, 1L << 20);
    public final Channel<String> pickupSlots = Channel.define("pickup-slots", String.class);

    private final ConsulatePortal portal;
    private final Notifier notifier;

    private final SubmitToPortal submitToPortal = new SubmitToPortal();
    private final RecordSubmissionFailed recordSubmissionFailed = new RecordSubmissionFailed();
    private final AwaitCheckChange awaitCheckChange = new AwaitCheckChange();
    private final RecordCheckStatus recordCheckStatus = new RecordCheckStatus();
    private final CheckDeadlineWatchdog checkDeadlineWatchdog = new CheckDeadlineWatchdog();
    private final RecordCheckOverdue recordCheckOverdue = new RecordCheckOverdue();
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(ConsulatePortal portal, Notifier notifier) {
        this.portal = portal;
        this.notifier = notifier;
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(submitToPortal).otherSteps(
                recordSubmissionFailed, awaitCheckChange, recordCheckStatus,
                checkDeadlineWatchdog, recordCheckOverdue, awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                applicationStatus, caseNumber, checkStatus, pickupSlot, traveler, checkStatusChanges, pickupSlots);
    }

    /** Start options carrying the 14 day limit; the timeout handler withdraws and notifies. */
    public StartFlowOptions.Builder startOptions(String requestId) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .timeout(LEGAL_LIMIT)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .methodTimeout(Duration.ofMinutes(2))
                        .retry(RetryPolicy.newBuilder()
                                .maximumAttempts(5)
                                .initialInterval(Duration.ofSeconds(5))
                                .backoffCoefficient(2.0)
                                .maximumInterval(Duration.ofMinutes(5))
                                .totalDuration(Duration.ofMinutes(30))
                                .build())
                        .addLock(AttributeLock.of(applicationStatus))
                        .build());
    }

    // ---- Steps ----

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal under our own reference and keep the case number."
    final class SubmitToPortal implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .initialInterval(Duration.ofSeconds(5))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofMinutes(5))
                            .totalDuration(Duration.ofMinutes(30))
                            .build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            applicationStatus.set(context, SUBMITTING);
            // The Flow ID is the portal reference, so every retry is the same submission.
            String reference = context.getFlowId();
            String caseId = portal.submit(reference, request);
            caseNumber.set(context, caseId);
            applicationStatus.set(context, CHECK_IN_PROGRESS);
            checkStatus.set(context, "received");
            checkStatusChanges.write(context, "received");
            return StepDecision.goToMany(
                    StepMovement.of(AwaitCheckChange.class, "received"),
                    StepMovement.of(CheckDeadlineWatchdog.class, null));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the portal kept refusing the submission and notify staff."
    final class RecordSubmissionFailed implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            applicationStatus.set(context, SUBMISSION_FAILED);
            notifier.notifyStaff(context.getFlowId() + "-submission-failed",
                    "Submission of application " + request.applicationNumber() + " failed after 5 tries");
            return StepDecision.forceComplete(new ApplicationOutcome(SUBMISSION_FAILED, null, null));
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Look up the consulate check status until it differs from the last known one."
    final class AwaitCheckChange implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // Worker-crash safety net only; the watchdog Timer owns the 3 day business limit.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(CHECK_LIMIT.plusHours(12))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .initialInterval(Duration.ofSeconds(5))
                            .totalDuration(CHECK_LIMIT.plusHours(12))
                            .build())
                    .onExecuteFailureProceedTo(RecordCheckOverdue.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String knownStatus) {
            String caseId = caseNumber.get(context);
            while (!context.isCancellationRequested()) {
                String latest = null;
                try {
                    latest = portal.lookupStatus(caseId);
                } catch (RuntimeException lookupFailed) {
                    // A failed lookup is "not known yet"; the watchdog bounds the wait.
                }
                if (latest != null && !latest.equals(knownStatus)) {
                    return StepDecision.goTo(RecordCheckStatus.class, latest);
                }
                context.recordHeartbeat(knownStatus);
                try {
                    Thread.sleep(POLL_INTERVAL.toMillis());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return StepDecision.deadEnd();
                }
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Commit a changed check status, publish it, and route on approved, refused, or keep waiting."
    final class RecordCheckStatus implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(applicationStatus))
                    .addExecuteLock(AttributeLock.of(checkStatus))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String latest) {
            if (!CHECK_IN_PROGRESS.equals(applicationStatus.get(context))) {
                return StepDecision.deadEnd(); // the check was already closed as overdue
            }
            checkStatus.set(context, latest);
            checkStatusChanges.write(context, latest);
            switch (latest) {
                case "approved":
                    applicationStatus.set(context, AWAITING_SLOT);
                    return StepDecision.goTo(AwaitPickupSlot.class, null)
                            .withCancelingSteps(CheckDeadlineWatchdog.class);
                case "refused":
                    applicationStatus.set(context, REFUSED);
                    return StepDecision.forceComplete(
                            new ApplicationOutcome(REFUSED, caseNumber.get(context), null));
                default:
                    return StepDecision.goTo(AwaitCheckChange.class, latest);
            }
        }
    }

    // dex:group group-id:overdue group-label:"Check deadline"
    // dex:explanation text:"Wait 3 days for the security check to finish, then declare it overdue."
    final class CheckDeadlineWatchdog implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(Timer.byDuration(CHECK_LIMIT, "check-deadline"));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            return StepDecision.goTo(RecordCheckOverdue.class, "")
                    .withCancelingSteps(AwaitCheckChange.class);
        }
    }

    // dex:group group-id:overdue group-label:"Check deadline"
    // dex:explanation text:"If the check is still unfinished, record it as overdue and notify staff."
    final class RecordCheckOverdue implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .addExecuteLock(AttributeLock.of(applicationStatus))
                    .addExecuteLock(AttributeLock.of(checkStatus))
                    .build();
        }

        @Override
        public StepDecision execute(Context context, String unused) {
            if (!CHECK_IN_PROGRESS.equals(applicationStatus.get(context))) {
                return StepDecision.deadEnd(); // the check finished first
            }
            applicationStatus.set(context, CHECK_OVERDUE);
            notifier.notifyStaff(context.getFlowId() + "-check-overdue",
                    "Security check for " + context.getFlowId() + " not finished within 3 days");
            return StepDecision.forceComplete(
                    new ApplicationOutcome(CHECK_OVERDUE, caseNumber.get(context), null));
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to pick a passport pickup slot and record it."
    final class AwaitPickupSlot implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            return Wait.until(pickupSlots.forOne());
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            String slot = pickupSlots.getConditionResults(context).get(0);
            pickupSlot.set(context, slot);
            applicationStatus.set(context, COMPLETED);
            return StepDecision.forceComplete(
                    new ApplicationOutcome(COMPLETED, caseNumber.get(context), slot));
        }
    }

    // ---- Flow timeout: the 14 day legal limit ----

    @Override
    public StepDecision handleTimeout(Context context) {
        // Idempotent: the portal withdraw and the notification are keyed by the Flow ID.
        portal.withdraw(context.getFlowId());
        applicationStatus.set(context, EXPIRED);
        Traveler who = traveler.get(context);
        notifier.notifyTraveler(context.getFlowId() + "-expired", who,
                "Your visa application " + context.getFlowId() + " expired and was withdrawn.");
        return StepDecision.forceComplete(new ApplicationOutcome(EXPIRED, caseNumber.get(context), null));
    }

    // ---- RPCs ----

    /** Traveler picks a pickup slot; only valid after approval and only once. */
    @RPC(lockAttributes = {"pickup-slot"})
    public void choosePickupSlot(Context context, String slot) {
        if (!AWAITING_SLOT.equals(applicationStatus.get(context))) {
            throw new IllegalStateException("pickup slot cannot be chosen now");
        }
        if (pickupSlot.get(context) != null) {
            throw new IllegalStateException("pickup slot already chosen");
        }
        pickupSlot.set(context, slot);
        pickupSlots.publish(context, slot);
    }

    // dex:field attribute-key:case-number value-type:string editable:false description:"Consulate case number"
    // dex:field attribute-key:check-status value-type:string editable:false description:"Security check status"
    @RPC(name = "GetDexSummary")
    public RPCResult<Map<String, Object>> getDexSummary(Context context) {
        // Missing values show as empty text: Map.of cannot hold null.
        return RPCResult.of(Map.of(
                "case-number", Objects.requireNonNullElse(caseNumber.get(context), ""),
                "check-status", Objects.requireNonNullElse(checkStatus.get(context), "")));
    }

    // dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
    // dex:field attribute-key:case-number value-type:string editable:false description:"Consulate case number"
    // dex:field attribute-key:check-status value-type:string editable:false description:"Security check status"
    // dex:field attribute-key:pickup-slot value-type:string editable:false description:"Passport pickup slot"
    @RPC(name = "GetDexDisplay")
    public RPCResult<Map<String, Object>> getDexDisplay(Context context) {
        return RPCResult.of(Map.of(
                "application-status", Objects.requireNonNullElse(applicationStatus.get(context), ""),
                "case-number", Objects.requireNonNullElse(caseNumber.get(context), ""),
                "check-status", Objects.requireNonNullElse(checkStatus.get(context), ""),
                "pickup-slot", Objects.requireNonNullElse(pickupSlot.get(context), "")));
    }
}
