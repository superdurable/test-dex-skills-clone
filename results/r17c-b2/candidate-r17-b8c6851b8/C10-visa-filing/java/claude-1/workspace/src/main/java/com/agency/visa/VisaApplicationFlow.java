package com.agency.visa;

import com.agency.visa.Dtos.PollInput;
import com.agency.visa.Dtos.StartRequest;
import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;
import java.util.List;

/**
 * One visa application, from submission to the consulate portal until pickup slot, refusal,
 * submission failure or the 14-day legal expiry. Flow ID = "visa-" + application number.
 *
 * <p>Status attributes are the read path for the application screen: {@code status-revision} grows on
 * every visible change, so readers can wait for "revision greater than the one I have".
 */
public class VisaApplicationFlow implements Flow<StartRequest> {
    public static final Duration LEGAL_LIMIT = seconds("VISA_LEGAL_LIMIT_SECONDS", Duration.ofDays(14));
    public static final Duration CHECK_LIMIT = seconds("VISA_CHECK_LIMIT_SECONDS", Duration.ofDays(3));
    /** Production limits are 14 and 3 days; the env overrides exist only to exercise the paths quickly. */
    private static Duration seconds(String env, Duration dflt) {
        String v = System.getenv(env);
        return v == null || v.isBlank() ? dflt : Duration.ofSeconds(Long.parseLong(v.trim()));
    }

    static final Duration MAX_POLL_INTERVAL = Duration.ofMinutes(5);

    public static final String SUBMITTING = "submitting";
    public static final String SECURITY_CHECK = "security check running";
    public static final String CHECK_OVERDUE = "check overdue";
    public static final String AWAITING_SLOT = "awaiting pickup slot";
    public static final String SLOT_REQUESTED = "pickup slot requested";
    public static final String COMPLETED = "completed";
    public static final String REFUSED = "refused";
    public static final String SUBMISSION_FAILED = "submission failed";
    public static final String EXPIRED = "expired";

    public final Attribute<String> applicationNumber = Attribute.define("application-number", String.class);
    public final Attribute<String> traveler = Attribute.define("traveler", String.class);
    public final Attribute<String> applicationStatus = Attribute.define("application-status", String.class);
    public final Attribute<String> checkStatus = Attribute.define("check-status", String.class);
    public final Attribute<String> caseNumber = Attribute.define("case-number", String.class);
    public final Attribute<String> pickupSlot = Attribute.define("pickup-slot", String.class);
    /** Epoch millis after which the security check counts as overdue. */
    public final Attribute<Long> checkDeadline = Attribute.define("check-deadline", Long.class);
    public final Attribute<Long> statusRevision = Attribute.define("status-revision", Long.class);
    public final Channel<String> pickupSlots = Channel.define("pickup-slots", String.class);

    private final Services services;
    private final SubmitApplication submitApplication = new SubmitApplication();
    private final RecordSubmissionFailed recordSubmissionFailed = new RecordSubmissionFailed();
    private final PollSecurityCheck pollSecurityCheck = new PollSecurityCheck();
    private final RecordCheckOverdue recordCheckOverdue = new RecordCheckOverdue();
    private final AwaitPickupSlot awaitPickupSlot = new AwaitPickupSlot();

    public VisaApplicationFlow(Services services) {
        this.services = services;
    }

    /** Needed by the Client to build RPC stubs (it subclasses the Flow without a constructor call). */
    @Override
    public StepList<StartRequest> getSteps() {
        return StepList.startStep(submitApplication)
                .otherSteps(recordSubmissionFailed, pollSecurityCheck, recordCheckOverdue, awaitPickupSlot);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(applicationNumber, traveler, applicationStatus, checkStatus, caseNumber,
                pickupSlot, checkDeadline, statusRevision, pickupSlots);
    }

    /** Sets the visible status and bumps the revision so waiting readers wake. */
    private void setStatus(Context context, String application, String check) {
        if (application != null) {
            applicationStatus.set(context, application);
        }
        if (check != null) {
            checkStatus.set(context, check);
        }
        Long rev = statusRevision.get(context);
        statusRevision.set(context, (rev == null ? 0L : rev) + 1L);
    }

    // ---------------------------------------------------------------- RPC

    /** The traveler picks a passport pickup slot; accepted only once, after approval. */
    @RPC(lockAttributes = {"application-status"})
    public RPCResult<String> choosePickupSlot(Context context, String slot) {
        if (slot == null || slot.isBlank()) {
            return RPCResult.of("rejected: slot is required");
        }
        if (!AWAITING_SLOT.equals(applicationStatus.get(context))) {
            return RPCResult.of("rejected: not awaiting a pickup slot (status: " + applicationStatus.get(context) + ")");
        }
        setStatus(context, SLOT_REQUESTED, null);
        pickupSlots.publish(context, slot);
        return RPCResult.of("accepted");
    }

    // ---------------------------------------------------------------- timeout (14 days)

    /** The legal limit: withdraw the case, record "expired", tell the traveler, close. */
    @Override
    public StepDecision handleTimeout(Context context) {
        String number = applicationNumber.get(context);
        String caseNo = caseNumber.get(context);
        if (caseNo != null) {
            services.withdrawCase(caseNo);
        }
        String who = traveler.get(context);
        services.notifyTraveler(number, who == null ? "" : who,
                "Your visa application " + number + " expired after 14 days and has been withdrawn.");
        setStatus(context, EXPIRED, null);
        return StepDecision.forceComplete(EXPIRED);
    }

    // ---------------------------------------------------------------- steps

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Submit the application to the consulate portal under a stable reference."
    final class SubmitApplication implements Step<StartRequest> {
        @Override
        public Class<StartRequest> getInputType() {
            return StartRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder()
                            .initialInterval(Duration.ofSeconds(1))
                            .backoffCoefficient(2.0)
                            .maximumInterval(Duration.ofSeconds(30))
                            .maximumAttempts(5)
                            .build())
                    .onExecuteFailureProceedTo(RecordSubmissionFailed.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, StartRequest request) {
            // The reference is derived from the application number: every retry is one submission.
            String reference = "visa-" + request.applicationNumber();
            String caseNo = services.submitApplication(
                    reference, request.applicationNumber(), request.traveler(), request.documents());
            caseNumber.set(context, caseNo);
            checkDeadline.set(context, Instant.now().plus(CHECK_LIMIT).toEpochMilli());
            setStatus(context, SECURITY_CHECK, "received");
            return StepDecision.goTo(PollSecurityCheck.class, new PollInput(caseNo, 0, false));
        }
    }

    // dex:group group-id:submission group-label:"Submission"
    // dex:explanation text:"Record that the portal kept refusing the submission and notify staff."
    final class RecordSubmissionFailed implements Step<StartRequest> {
        @Override
        public Class<StartRequest> getInputType() {
            return StartRequest.class;
        }

        @Override
        public StepDecision execute(Context context, StartRequest request) {
            services.notifyStaff(request.applicationNumber(),
                    "Submission failed: the consulate portal refused application " + request.applicationNumber()
                            + " after 5 tries.");
            setStatus(context, SUBMISSION_FAILED, null);
            return StepDecision.forceComplete(SUBMISSION_FAILED);
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Wait, then look up the consulate security check status once per round."
    final class PollSecurityCheck implements Step<PollInput> {
        @Override
        public Class<PollInput> getInputType() {
            return PollInput.class;
        }

        @Override
        public Wait waitFor(Context context, PollInput in) {
            if (in.round() == 0) {
                return Wait.skipImmediately();
            }
            // 5s, 10s, 20s ... up to 5 minutes; a few hours to 3 days is the expected check length.
            long seconds = Math.min(MAX_POLL_INTERVAL.toSeconds(), 5L << Math.min(in.round() - 1, 10));
            if (!in.overdue()) {
                Long deadline = checkDeadline.get(context);
                if (deadline != null) {
                    long remaining = (deadline - Instant.now().toEpochMilli() + 999) / 1000;
                    seconds = Math.max(1, Math.min(seconds, remaining));
                }
            }
            return Wait.until(Timer.byDuration(Duration.ofSeconds(seconds)));
        }

        @Override
        public StepDecision execute(Context context, PollInput in) {
            String status = services.securityCheckStatus(in.caseNumber());
            if (!status.equals(checkStatus.get(context))) {
                setStatus(context, null, status);
            }
            switch (status) {
                case "approved":
                    setStatus(context, AWAITING_SLOT, null);
                    return StepDecision.goTo(AwaitPickupSlot.class, in.caseNumber());
                case "refused":
                    setStatus(context, REFUSED, null);
                    return StepDecision.forceComplete(REFUSED);
                default:
                    break;
            }
            Long deadline = checkDeadline.get(context);
            if (!in.overdue() && deadline != null && Instant.now().toEpochMilli() >= deadline) {
                return StepDecision.goTo(RecordCheckOverdue.class, in);
            }
            return StepDecision.goTo(PollSecurityCheck.class,
                    new PollInput(in.caseNumber(), in.round() + 1, in.overdue()));
        }
    }

    // dex:group group-id:security-check group-label:"Security check"
    // dex:explanation text:"Record that the check took longer than 3 days and notify staff once."
    final class RecordCheckOverdue implements Step<PollInput> {
        @Override
        public Class<PollInput> getInputType() {
            return PollInput.class;
        }

        @Override
        public StepDecision execute(Context context, PollInput in) {
            services.notifyStaff(applicationNumber.get(context),
                    "Security check overdue: case " + in.caseNumber() + " has not finished within 3 days.");
            setStatus(context, CHECK_OVERDUE, null);
            // The case stays live at the consulate; keep looking until it finishes or the 14 days end.
            return StepDecision.goTo(PollSecurityCheck.class, new PollInput(in.caseNumber(), in.round() + 1, true));
        }
    }

    // dex:group group-id:pickup group-label:"Passport pickup"
    // dex:explanation text:"Wait for the traveler to pick a passport pickup slot, then finish."
    final class AwaitPickupSlot implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(applicationStatus)).build();
        }

        @Override
        public Wait waitFor(Context context, String caseNo) {
            return Wait.until(pickupSlots.forOne());
        }

        @Override
        public StepDecision execute(Context context, String caseNo) {
            List<String> slots = pickupSlots.getConditionResults(context);
            pickupSlot.set(context, slots.get(0));
            setStatus(context, COMPLETED, null);
            return StepDecision.gracefulComplete(COMPLETED);
        }
    }
}
