package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import shelter.Dtos.VisitRequest;
import shelter.Dtos.VisitResult;

/**
 * One home visit, tracked by its own visit number (the Flow ID). Looked up, retried (a new run after the visit
 * ended) and stopped by that number; started by an adoption application or directly by a partner shelter.
 *
 * Book the visit at the visit service, poll it with growing Timer intervals until pass or fail, and report the
 * result to the application that started it. A stop request cancels the booking. After 21 days the Flow timeout
 * handler cancels the booking and ends the visit as "expired".
 */
public class HomeVisitFlow implements Flow<VisitRequest> {
    public static final Duration VISIT_TIMEOUT = Duration.ofDays(21);

    /** booking, scheduled, pass, fail, cancelled, expired */
    public final Attribute<String> visitStatus = Attribute.define("visit-status", String.class);
    /** pass, fail, cancelled, expired: set once the visit ended */
    public final Attribute<String> visitResult = Attribute.define("visit-result", String.class);
    public final Attribute<VisitRequest> request = Attribute.define("visit-request", VisitRequest.class);
    public final Channel<String> stopRequests = Channel.define("stop-requests", String.class);

    private final VisitServiceClient service;
    private final AtomicReference<Client> client;

    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final CancelVisit cancelVisit = new CancelVisit();
    private final RecordVisitResult recordVisitResult = new RecordVisitResult();
    private final ReportVisitResult reportVisitResult = new ReportVisitResult();

    public HomeVisitFlow(VisitServiceClient service, AtomicReference<Client> client) {
        this.service = service;
        this.client = client;
    }

    @Override
    public StepList<VisitRequest> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(pollVisit, cancelVisit, recordVisitResult, reportVisitResult);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitStatus, visitResult, request, stopRequests);
    }

    /** Stop request from the visit team or from the withdrawn application. A no-op once the visit ended. */
    @RPC
    public RPCResult<String> stopVisit(Context context, String reason) {
        stopRequests.publish(context, reason == null ? "stop" : reason);
        return RPCResult.of("stop requested");
    }

    private static RetryPolicy callRetry() {
        return RetryPolicy.newBuilder().initialInterval(Duration.ofSeconds(1)).maximumInterval(Duration.ofMinutes(1))
                .totalDuration(Duration.ofDays(21)).build();
    }

    private static StepOptions httpStepOptions() {
        return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(60)).executeRetry(callRetry()).build();
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Book the home visit at the visit service, once per run."
    final class BookVisit implements Step<VisitRequest> {
        public Class<VisitRequest> getInputType() { return VisitRequest.class; }

        public StepOptions getStepOptions() { return httpStepOptions(); }

        public StepDecision execute(Context context, VisitRequest input) {
            request.set(context, input);
            // Same reference on every retry of this run; a later run (after the visit ended) books again.
            String reference = input.visitNumber() + ":" + context.getRunId();
            String status;
            try {
                status = service.book(reference, input);
            } catch (IOException e) {
                throw new IllegalStateException(e.getMessage(), e);
            }
            visitStatus.set(context, status);
            return StepDecision.goTo(PollVisit.class, 0);
        }
    }

    // dex:group group-id:visit group-label:"Visit"
    // dex:explanation text:"Wait with a growing interval, or for a stop request, then read the visit status."
    final class PollVisit implements Step<Integer> {
        public Class<Integer> getInputType() { return Integer.class; }

        public StepOptions getStepOptions() { return httpStepOptions(); }

        public Wait waitFor(Context context, Integer round) {
            long seconds = Math.min(600L, 2L << Math.min(round, 20));
            return Wait.anyOf(stopRequests.forOne(), Timer.byDuration(Duration.ofSeconds(seconds)));
        }

        public StepDecision execute(Context context, Integer round) {
            List<String> stops = stopRequests.getConditionResults(context);
            if (stops != null && !stops.isEmpty()) {
                return StepDecision.goTo(CancelVisit.class, (Void) null);
            }
            String status;
            try {
                status = service.status(context.getFlowId());
            } catch (IOException e) {
                throw new IllegalStateException(e.getMessage(), e);
            }
            return switch (status) {
                case "pass", "fail", "cancelled" -> StepDecision.goTo(RecordVisitResult.class, status);
                default -> StepDecision.goTo(PollVisit.class, round + 1);
            };
        }
    }

    // dex:group group-id:visit group-label:"Visit"
    // dex:explanation text:"Cancel the booking so no visitor is sent."
    final class CancelVisit implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }

        public StepOptions getStepOptions() { return httpStepOptions(); }

        public StepDecision execute(Context context, Void input) {
            String status;
            try {
                status = service.cancel(context.getFlowId());
            } catch (IOException e) {
                throw new IllegalStateException(e.getMessage(), e);
            }
            // A visit that was already done keeps its result.
            String result = "pass".equals(status) || "fail".equals(status) ? status : "cancelled";
            return StepDecision.goTo(RecordVisitResult.class, result);
        }
    }

    // dex:group group-id:result group-label:"Result"
    // dex:explanation text:"Store the visit result so it can be read and reconciled."
    final class RecordVisitResult implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepDecision execute(Context context, String result) {
            visitStatus.set(context, result);
            visitResult.set(context, result);
            return StepDecision.goTo(ReportVisitResult.class, result);
        }
    }

    // dex:group group-id:result group-label:"Result"
    // dex:explanation text:"Tell the application that started this visit how it ended, then finish."
    final class ReportVisitResult implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().executeMethodTimeout(Duration.ofSeconds(90)).executeRetry(callRetry()).build();
        }

        public StepDecision execute(Context context, String result) {
            report(context, request.get(context), result);
            return StepDecision.gracefulComplete(result);
        }
    }

    /** Report to the owning application, when there is one. The application treats repeats and late reports as no-ops. */
    private void report(Context context, VisitRequest req, String result) {
        if (req == null || req.reportToApplication() == null || req.reportToApplication().isBlank()) return;
        try {
            AdoptionApplicationFlow stub = client.get().newRpcStub(AdoptionApplicationFlow.class, req.reportToApplication());
            client.get().invokeRPC(stub::reportVisitResult, new VisitResult(context.getFlowId(), result));
        } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException closed) {
            // The application is already closed (withdrawn or decided): nothing to tell.
        }
    }

    /** 21 days passed and nobody stopped the visit: cancel the booking and end the visit as expired. */
    @Override
    public StepDecision handleTimeout(Context context) {
        String status;
        try {
            status = service.cancel(context.getFlowId());
        } catch (IOException e) {
            throw new IllegalStateException(e.getMessage(), e);
        }
        String result = "pass".equals(status) || "fail".equals(status) ? status : "expired";
        visitStatus.set(context, result);
        visitResult.set(context, result);
        report(context, request.get(context), result);
        return StepDecision.forceComplete(result);
    }

    public static StartFlowOptions startOptions(String requestId) {
        return StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                .timeout(VISIT_TIMEOUT)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .timeoutHandlerOptions(FlowTimeoutHandlerOptions.newBuilder()
                        .methodTimeout(Duration.ofSeconds(90)).retry(callRetry()).build())
                .build();
    }
}
