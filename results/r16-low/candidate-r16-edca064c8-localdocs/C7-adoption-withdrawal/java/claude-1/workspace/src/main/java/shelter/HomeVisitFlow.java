package shelter;

import io.superdurable.dex.*;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import shelter.Dtos.AwaitInput;
import shelter.Dtos.VisitRequest;

/**
 * One home visit, tracked by its visit number (the Flow ID). Started by adoption applications and
 * directly by partner shelters. Ends with pass or fail, or cancelled / expired (21 days).
 */
public class HomeVisitFlow implements Flow<VisitRequest> {
    public static final Duration MAX_VISIT = Duration.ofDays(21);
    private static final long MAX_POLL_SECONDS = 60;

    /** Final result: pass, fail, cancelled or expired. Absent while the visit is going. */
    public final Attribute<String> visitResult = Attribute.define("visit-result", String.class);
    /** Application the visit belongs to; lets a caller recognise its own visit. */
    public final Attribute<String> applicationNumber = Attribute.define("visit-application-number", String.class);
    public final Channel<String> cancelRequests = Channel.define("visit-cancel-requests", String.class);

    private final VisitServiceClient service;
    private final BookVisit bookVisit = new BookVisit();
    private final AwaitVisit awaitVisit = new AwaitVisit();
    private final CancelAtService cancelAtService = new CancelAtService();

    public HomeVisitFlow(VisitServiceClient service) {
        this.service = service;
    }

    @Override
    public StepList<VisitRequest> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(awaitVisit, cancelAtService);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitResult, applicationNumber, cancelRequests);
    }

    /** Stops the visit by its visit number: no visitor is sent. A no-op answer if it already ended. */
    @RPC
    public void cancelVisit(Context context, String reason) {
        cancelRequests.publish(context, reason == null ? "cancelled" : reason);
    }

    @RPC
    public RPCResult<String> getVisitResult(Context context) {
        String r = visitResult.get(context);
        return RPCResult.of(r == null ? "scheduled" : r);
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Book the visit once, unless it was cancelled before booking."
    final class BookVisit implements Step<VisitRequest> {
        @Override
        public Class<VisitRequest> getInputType() {
            return VisitRequest.class;
        }

        @Override
        public Wait waitFor(Context context, VisitRequest visit) {
            // Ready at once; picks up a cancellation that arrived before the booking.
            return Wait.until(cancelRequests.atMost(1));
        }

        @Override
        public StepDecision execute(Context context, VisitRequest visit) {
            applicationNumber.set(context, visit.applicationNumber());
            if (!cancelRequests.getConditionResults(context).isEmpty()) {
                visitResult.set(context, "cancelled");
                return StepDecision.gracefulComplete("cancelled");
            }
            // The reference is the same on every retry of this run, and new for a later run.
            service.book(context.getFlowId() + ":" + context.getRunId(), visit);
            long deadline = context.getFlowStartedAt().plus(MAX_VISIT).getEpochSecond();
            return StepDecision.goTo(AwaitVisit.class, new AwaitInput(deadline, 0));
        }
    }

    // dex:group group-id:waiting group-label:"Waiting for the visit"
    // dex:explanation text:"Poll the visit result until pass, fail, a cancellation or the 21-day limit."
    final class AwaitVisit implements Step<AwaitInput> {
        @Override
        public Class<AwaitInput> getInputType() {
            return AwaitInput.class;
        }

        @Override
        public Wait waitFor(Context context, AwaitInput in) {
            long remaining = in.deadlineEpochSeconds() - Instant.now().getEpochSecond();
            long delay = Math.min(MAX_POLL_SECONDS, 1L << Math.min(in.round(), 20));
            delay = Math.max(1, Math.min(delay, remaining));
            return Wait.anyOf(cancelRequests.forOne(), Timer.byDuration(Duration.ofSeconds(delay)));
        }

        @Override
        public StepDecision execute(Context context, AwaitInput in) {
            List<String> cancels = cancelRequests.getConditionResults(context);
            if (!cancels.isEmpty()) {
                return StepDecision.goTo(CancelAtService.class, "cancelled");
            }
            String status = service.status(context.getFlowId());
            switch (status) {
                case "pass":
                case "fail":
                case "cancelled":
                    visitResult.set(context, status);
                    return StepDecision.gracefulComplete(status);
                default:
                    if (Instant.now().getEpochSecond() >= in.deadlineEpochSeconds()) {
                        return StepDecision.goTo(CancelAtService.class, "expired");
                    }
                    return StepDecision.goTo(AwaitVisit.class, new AwaitInput(in.deadlineEpochSeconds(), in.round() + 1));
            }
        }
    }

    // dex:group group-id:cancel group-label:"Cancellation"
    // dex:explanation text:"Cancel the scheduled visit at the visit service and record how it ended."
    final class CancelAtService implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(Context context, String reason) {
            String status = service.cancel(context.getFlowId());
            // A visit that was already done keeps its pass or fail.
            String result = ("pass".equals(status) || "fail".equals(status)) ? status : reason;
            visitResult.set(context, result);
            return StepDecision.gracefulComplete(result);
        }
    }
}
