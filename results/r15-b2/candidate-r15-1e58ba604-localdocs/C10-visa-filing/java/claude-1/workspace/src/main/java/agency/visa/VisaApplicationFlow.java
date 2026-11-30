package agency.visa;

import io.superdurable.dex.*;
import java.time.Duration;

/** One visa application, from submission to the consulate through passport pickup. */
public class VisaApplicationFlow implements Flow<ApplicationRequest> {
    public static final Duration APPLICATION_LIMIT = Duration.ofDays(14);
    public static final Duration CHECK_LIMIT = Duration.ofDays(3);
    private static final Duration FAST_POLL = Duration.ofSeconds(15);
    private static final Duration SLOW_POLL = Duration.ofMinutes(5);
    private static final int FAST_POLL_ROUNDS = 20;

    public static final String SUBMITTING = "submitting";
    public static final String CHECKING = "security check";
    public static final String APPROVED = "approved";
    public static final String PICKUP_SCHEDULED = "pickup scheduled";
    public static final String REFUSED = "refused";
    public static final String SUBMISSION_FAILED = "submission failed";
    public static final String CHECK_OVERDUE = "check overdue";
    public static final String EXPIRED = "expired";

    public final Attribute<String> status = Attribute.define("application-status", String.class);
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    public final Attribute<String> traveler = Attribute.define("traveler", String.class);
    /** Grows with every visible change; viewers wait for it to pass the value they last saw. */
    public final Attribute<Long> revision = Attribute.define("revision", Long.class);
    public final Channel<String> pickupSlots = Channel.define("pickup-slots", String.class);

    private final Services services;
    private final SubmitApplication submitApplication = new SubmitApplication();
    private final RecordSubmissionFailed recordSubmissionFailed = new RecordSubmissionFailed();
    private final AwaitSecurityCheck awaitSecurityCheck = new AwaitSecurityCheck();
    private final RecoverCheckLookup recoverCheckLookup = new RecoverCheckLookup();
    private final RecordCheckOverdue recordCheckOverdue = new RecordCheckOverdue();
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(Services services) {
        this.services = services;
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(submitApplication).otherSteps(
                recordSubmissionFailed, awaitSecurityCheck, recoverCheckLookup, recordCheckOverdue, awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(status, checkStatus, caseNumber, pickupSlot, traveler, revision, pickupSlots);
    }

    /** Initial Attributes for a start; the first Step sees them. */
    public StartFlowOptions.Builder initialState(StartFlowOptions.Builder builder, ApplicationRequest request) {
        return builder
                .addAttribute(status, SUBMITTING)
                .addAttribute(checkStatus, "not started")
                .addAttribute(traveler, request.traveler())
                .addAttribute(revision, 0L);
    }

    private void record(Context context, String newStatus, String newCheckStatus) {
        if (newStatus != null) {
            status.set(context, newStatus);
        }
        if (newCheckStatus != null) {
            checkStatus.set(context, newCheckStatus);
        }
        Long current = revision.get(context);
        revision.set(context, Math.max(System.currentTimeMillis(), (current == null ? 0L : current) + 1L));
    }

    private static String portalReference(Context context) {
        return context.getFlowId() + "-submission";
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal and keep the case number."
    final class SubmitApplication implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .initialInterval(Duration.ofSeconds(1))
                            .totalDuration(Duration.ofMinutes(10))
                            .build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            // The reference is stable across retries, so the portal treats them as one submission.
            String number = services.submitApplication(portalReference(context), request);
            caseNumber.set(context, number);
            record(context, CHECKING, "submitted");
            long deadline = System.currentTimeMillis() + CHECK_LIMIT.toMillis();
            return StepDecision.goTo(AwaitSecurityCheck.class, new CheckInput(number, 0, deadline));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the portal kept refusing the submission and tell staff."
    final class RecordSubmissionFailed implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest request) {
            record(context, SUBMISSION_FAILED, null);
            services.notifyStaff(request.applicationNumber(),
                    "Submission to the consulate portal failed after 5 tries");
            return StepDecision.forceComplete(SUBMISSION_FAILED);
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Look up the consulate security check status until it is approved, refused, or overdue."
    final class AwaitSecurityCheck implements Step<CheckInput> {
        @Override
        public Class<CheckInput> getInputType() {
            return CheckInput.class;
        }

        @Override
        public Wait waitFor(Context context, CheckInput input) {
            if (input.round() == 0) {
                return Wait.skipImmediately();
            }
            Duration interval = input.round() <= FAST_POLL_ROUNDS ? FAST_POLL : SLOW_POLL;
            long remainingMs = input.deadlineEpochMs() - System.currentTimeMillis();
            Duration wait = Duration.ofMillis(Math.max(1000, Math.min(interval.toMillis(), remainingMs)));
            return Wait.until(Timer.byDuration(wait));
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(5)
                            .initialInterval(Duration.ofSeconds(1))
                            .totalDuration(Duration.ofMinutes(10))
                            .build())
                    .onExecuteFailureProceedTo(RecoverCheckLookup.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, CheckInput input) {
            String latest = services.checkStatus(input.caseNumber());
            String known = checkStatus.get(context);
            if (!latest.equals(known)) {
                record(context, null, latest);
            }
            switch (latest) {
                case "approved":
                    record(context, APPROVED, null);
                    return StepDecision.goTo(AwaitPickupSlot.class, input.caseNumber());
                case "refused":
                    record(context, REFUSED, null);
                    return StepDecision.forceComplete(REFUSED);
                default:
                    if (System.currentTimeMillis() >= input.deadlineEpochMs()) {
                        return StepDecision.goTo(RecordCheckOverdue.class, input);
                    }
                    return StepDecision.goTo(AwaitSecurityCheck.class,
                            new CheckInput(input.caseNumber(), input.round() + 1, input.deadlineEpochMs()));
            }
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"After repeated lookup failures, keep polling unless the three day check window has passed."
    final class RecoverCheckLookup implements Step<CheckInput> {
        @Override
        public Class<CheckInput> getInputType() {
            return CheckInput.class;
        }

        @Override
        public StepDecision execute(Context context, CheckInput input) {
            if (System.currentTimeMillis() >= input.deadlineEpochMs()) {
                return StepDecision.goTo(RecordCheckOverdue.class, input);
            }
            return StepDecision.goTo(AwaitSecurityCheck.class,
                    new CheckInput(input.caseNumber(), input.round() + 1, input.deadlineEpochMs()));
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Record that the check did not finish within three days and tell staff."
    final class RecordCheckOverdue implements Step<CheckInput> {
        @Override
        public Class<CheckInput> getInputType() {
            return CheckInput.class;
        }

        @Override
        public StepDecision execute(Context context, CheckInput input) {
            record(context, CHECK_OVERDUE, null);
            services.notifyStaff(applicationNumberOf(context),
                    "Security check for case " + input.caseNumber() + " did not finish within 3 days");
            return StepDecision.forceComplete(CHECK_OVERDUE);
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to pick a passport pickup slot."
    final class AwaitPickupSlot implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(Context context, String caseNo) {
            return Wait.until(pickupSlots.forOne());
        }

        @Override
        public StepDecision execute(Context context, String caseNo) {
            String slot = pickupSlots.getConditionResults(context).get(0);
            pickupSlot.set(context, slot);
            record(context, PICKUP_SCHEDULED, null);
            return StepDecision.forceComplete(PICKUP_SCHEDULED);
        }
    }

    /** The traveler picks a pickup slot; only valid once the application is approved. */
    @RPC
    public void choosePickupSlot(Context context, String slot) {
        if (slot == null || slot.isBlank()) {
            throw new IllegalArgumentException("slot is required");
        }
        if (!APPROVED.equals(status.get(context))) {
            throw new IllegalStateException("pickup slot can only be chosen once approved; status is " + status.get(context));
        }
        pickupSlots.publish(context, slot);
    }

    /** Expiry: 14 days after the start, anything still going is closed. */
    @Override
    public StepDecision handleTimeout(Context context) {
        String number = caseNumber.get(context);
        if (number != null) {
            services.withdraw(number); // withdrawing twice is harmless
        }
        String who = traveler.get(context);
        String appNumber = applicationNumberOf(context);
        services.notifyTraveler(appNumber, who == null ? "" : who,
                "Your visa application " + appNumber + " expired after 14 days and was closed.");
        record(context, EXPIRED, null);
        return StepDecision.forceComplete(EXPIRED);
    }

    static String flowIdFor(String applicationNumber) {
        return "visa-" + applicationNumber;
    }

    static String applicationNumberOf(Context context) {
        return context.getFlowId().substring("visa-".length());
    }
}
