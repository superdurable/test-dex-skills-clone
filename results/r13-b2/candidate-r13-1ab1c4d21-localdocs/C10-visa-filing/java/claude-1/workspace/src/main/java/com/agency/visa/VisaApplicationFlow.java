package com.agency.visa;

import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;

/**
 * One visa application, from submission to the consulate through the security check and the
 * passport pickup slot. The Flow timeout (14 days) is the legal limit and ends the application as
 * "expired".
 */
public class VisaApplicationFlow implements Flow<VisaApplication> {
    // Overridable only for testing: -Dvisa.legalLimit=PT1M, -Dvisa.checkLimit=PT30S (ISO-8601).
    public static final Duration LEGAL_LIMIT = Duration.parse(System.getProperty("visa.legalLimit", "P14D"));
    public static final Duration CHECK_LIMIT = Duration.parse(System.getProperty("visa.checkLimit", "P3D"));
    private static final Duration FIRST_POLL = Duration.ofSeconds(2);
    private static final Duration MAX_POLL = Duration.ofMinutes(10);

    public static final String SUBMITTING = "submitting";
    public static final String CHECK_IN_PROGRESS = "security check in progress";
    public static final String AWAITING_SLOT = "approved, awaiting pickup slot";
    public static final String COMPLETED = "completed";
    public static final String REFUSED = "refused";
    public static final String SUBMISSION_FAILED = "submission failed";
    public static final String CHECK_OVERDUE = "check overdue";
    public static final String EXPIRED = "expired";

    public final Attribute<String> applicationNumber = Attribute.define("application-number", String.class);
    public final Attribute<String> traveler = Attribute.define("traveler", String.class);
    public final Attribute<String> stage = Attribute.define("stage", String.class);
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<Long> checkDeadline = Attribute.define("check-deadline-epoch-ms", Long.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Attribute<String> pickupSlotRequested = Attribute.define("pickup-slot-requested", String.class);
    /** Grows with every visible change; watchers wait for it to pass the revision they know. */
    public final Attribute<Long> statusRevision = Attribute.define("status-revision", Long.class);
    public final Channel<String> pickupSlots = Channel.define("pickup-slots", String.class);

    private final Services services;
    private final SubmitApplication submitApplication = new SubmitApplication();
    private final SubmissionFailed submissionFailed = new SubmissionFailed();
    private final CheckSecurity checkSecurity = new CheckSecurity();
    private final ResumeChecking resumeChecking = new ResumeChecking();
    private final CheckOverdue checkOverdue = new CheckOverdue();
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(Services services) {
        this.services = services;
    }

    public static String flowId(String applicationNumber) {
        return "visa-" + applicationNumber;
    }

    @Override
    public StepList<VisaApplication> getSteps() {
        return StepList.startStep(submitApplication)
                .otherSteps(submissionFailed, checkSecurity, resumeChecking, checkOverdue, awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(applicationNumber, traveler, stage, checkStatus, caseNumber, checkDeadline,
                pickupSlot, pickupSlotRequested, statusRevision, pickupSlots);
    }

    /** Options for the Flow start: the 14-day legal limit handled by {@link #handleTimeout}. */
    public StartFlowOptions.Builder startOptions(VisaApplication app) {
        return StartFlowOptions.newBuilder()
                .timeout(LEGAL_LIMIT)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .addLock(AttributeLock.of(statusRevision))
                        .build())
                .addAttribute(applicationNumber, app.applicationNumber())
                .addAttribute(traveler, app.traveler())
                .addAttribute(stage, SUBMITTING)
                .addAttribute(statusRevision, 1L);
    }

    /** Records a visible change. Callers hold the statusRevision lock. */
    private void record(Context context, String newStage, String newCheckStatus) {
        if (newStage != null) {
            stage.set(context, newStage);
        }
        if (newCheckStatus != null) {
            checkStatus.set(context, newCheckStatus);
        }
        Long current = statusRevision.get(context);
        statusRevision.set(context, (current == null ? 0L : current) + 1L);
    }

    private static StepOptions lockedRevision(VisaApplicationFlow flow, StepOptions.Builder b) {
        return b.addExecuteLock(AttributeLock.of(flow.statusRevision)).build();
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal under a stable reference, with 5 tries."
    final class SubmitApplication implements Step<VisaApplication> {
        @Override
        public Class<VisaApplication> getInputType() {
            return VisaApplication.class;
        }

        @Override
        public StepDecision execute(Context context, VisaApplication app) {
            // The reference is stable across retries, so the portal treats repeats as one submission.
            String reference = context.getFlowId();
            String caseNo = services.submitApplication(reference, app);
            caseNumber.set(context, caseNo);
            checkDeadline.set(context, Instant.now().plus(CHECK_LIMIT).toEpochMilli());
            record(context, CHECK_IN_PROGRESS, "received");
            return StepDecision.goTo(CheckSecurity.class, 0);
        }

        @Override
        public StepOptions getStepOptions() {
            return lockedRevision(VisaApplicationFlow.this, StepOptions.newBuilder()
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofSeconds(30))
                            .build())
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .onExecuteFailureProceedTo(SubmissionFailed.class));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record the failed submission and notify staff."
    final class SubmissionFailed implements Step<VisaApplication> {
        @Override
        public Class<VisaApplication> getInputType() {
            return VisaApplication.class;
        }

        @Override
        public StepDecision execute(Context context, VisaApplication app) {
            services.notifyStaff(app.applicationNumber(),
                    "Submission to the consulate portal failed after 5 tries for " + app.traveler());
            record(context, SUBMISSION_FAILED, null);
            return StepDecision.forceComplete(SUBMISSION_FAILED);
        }

        @Override
        public StepOptions getStepOptions() {
            return lockedRevision(VisaApplicationFlow.this, StepOptions.newBuilder());
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"Look up the security check status, with growing pauses, until it is final or overdue."
    final class CheckSecurity implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public Wait waitFor(Context context, Integer round) {
            if (round == 0) {
                return Wait.skipImmediately();
            }
            long pauseMs = Math.min(FIRST_POLL.toMillis() << Math.min(round, 20), MAX_POLL.toMillis());
            Long deadline = checkDeadline.get(context);
            if (deadline != null) {
                pauseMs = Math.min(pauseMs, Math.max(0, deadline - Instant.now().toEpochMilli()));
            }
            return Wait.until(Timer.byDuration(Duration.ofSeconds(Math.max(1, (pauseMs + 999) / 1000))));
        }

        @Override
        public StepDecision execute(Context context, Integer round) {
            String status = services.checkStatus(caseNumber.get(context));
            String known = checkStatus.get(context);
            switch (status) {
                case "approved":
                    record(context, AWAITING_SLOT, "approved");
                    return StepDecision.goTo(AwaitPickupSlot.class, null);
                case "refused":
                    record(context, REFUSED, "refused");
                    return StepDecision.forceComplete(REFUSED);
                default:
                    if (!status.equals(known)) {
                        record(context, null, status);
                    }
                    Long deadline = checkDeadline.get(context);
                    if (deadline != null && Instant.now().toEpochMilli() >= deadline) {
                        return StepDecision.goTo(CheckOverdue.class, null);
                    }
                    return StepDecision.goTo(CheckSecurity.class, round + 1);
            }
        }

        @Override
        public StepOptions getStepOptions() {
            return lockedRevision(VisaApplicationFlow.this, StepOptions.newBuilder()
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .onExecuteFailureProceedTo(ResumeChecking.class));
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"After a lookup failed repeatedly, carry on with the next lookup round."
    final class ResumeChecking implements Step<Integer> {
        @Override
        public Class<Integer> getInputType() {
            return Integer.class;
        }

        @Override
        public StepDecision execute(Context context, Integer round) {
            Long deadline = checkDeadline.get(context);
            if (deadline != null && Instant.now().toEpochMilli() >= deadline) {
                return StepDecision.goTo(CheckOverdue.class, null);
            }
            return StepDecision.goTo(CheckSecurity.class, round + 1);
        }
    }

    // dex:group group-id:check group-label:"Security check"
    // dex:explanation text:"The check did not finish within 3 days: record it as overdue and notify staff."
    final class CheckOverdue implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            services.notifyStaff(applicationNumber.get(context),
                    "Security check for case " + caseNumber.get(context) + " is overdue (not finished within 3 days)");
            record(context, CHECK_OVERDUE, null);
            return StepDecision.forceComplete(CHECK_OVERDUE);
        }

        @Override
        public StepOptions getStepOptions() {
            return lockedRevision(VisaApplicationFlow.this, StepOptions.newBuilder());
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to pick a passport pickup slot, then finish the application."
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
            record(context, COMPLETED, null);
            return StepDecision.forceComplete(COMPLETED);
        }

        @Override
        public StepOptions getStepOptions() {
            return lockedRevision(VisaApplicationFlow.this, StepOptions.newBuilder());
        }
    }

    /** User action: the traveler picks the passport pickup slot. Only possible after approval. */
    @RPC(lockAttributes = {"pickup-slot-requested"})
    public RPCResult<String> choosePickupSlot(Context context, String slot) {
        if (slot == null || slot.isBlank()) {
            throw new IllegalArgumentException("pickup slot must not be empty");
        }
        if (!AWAITING_SLOT.equals(stage.get(context))) {
            throw new IllegalStateException("pickup slot can be chosen only after approval; application is: "
                    + stage.get(context));
        }
        if (pickupSlotRequested.get(context) != null) {
            throw new IllegalStateException("a pickup slot was already chosen: " + pickupSlotRequested.get(context));
        }
        pickupSlotRequested.set(context, slot);
        pickupSlots.publish(context, slot);
        return RPCResult.of(slot);
    }

    /** The 14-day legal limit: expire, withdraw the consulate case, notify the traveler. */
    @Override
    public StepDecision handleTimeout(Context context) {
        String caseNo = caseNumber.get(context);
        if (caseNo != null) {
            services.withdraw(caseNo);
        }
        services.notifyTraveler(applicationNumber.get(context), traveler.get(context),
                "Your visa application " + applicationNumber.get(context)
                        + " expired: it was not finished within 14 days. The consulate case was withdrawn.");
        record(context, EXPIRED, null);
        return StepDecision.forceComplete(EXPIRED);
    }
}
