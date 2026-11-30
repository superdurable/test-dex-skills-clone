package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.time.Duration;
import java.util.UUID;

/**
 * One home visit as its own tracked job. The Flow ID is the visit number: the visit team looks it up, retries
 * it (a new start once it is no longer running) and stops it (stopVisit RPC) by that number, and partner
 * shelters start it directly. It books the visit at the visit service and polls until pass or fail.
 */
public class HomeVisitFlow implements Flow<HomeVisitFlow.VisitRequest> {
    public record VisitRequest(String applicationNumber, String applicant, String animal, String reportToApplication) {}

    public static final String SCHEDULED = "SCHEDULED";

    public final Attribute<String> visitStatus = Attribute.define("visit-status", String.class);
    public final Attribute<String> applicationNumber = Attribute.define("visit-application-number", String.class);
    public final Attribute<String> reportTo = Attribute.define("visit-report-to", String.class);

    /** The Flow timeout for a visit nobody stops. */
    public static final Duration VISIT_LIMIT = Duration.ofDays(21);

    private final VisitService visits;
    private final ClientRef clientRef;

    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final StopVisit stopVisit = new StopVisit();
    private final ReportVisit reportVisit = new ReportVisit();

    public HomeVisitFlow(VisitService visits, ClientRef clientRef) {
        this.visits = visits;
        this.clientRef = clientRef;
    }

    @Override
    public StepList<VisitRequest> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(pollVisit, stopVisit, reportVisit);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitStatus, applicationNumber, reportTo);
    }

    /** Starts the visit job. The caller supplies the request ID that identifies this logical start. */
    public String start(Client client, String visitNumber, VisitRequest request, String requestId, Duration limit) {
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                .timeout(limit)
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .addAttribute(visitStatus, "BOOKING");
        if (request.applicationNumber() != null) options.addAttribute(applicationNumber, request.applicationNumber());
        if (request.reportToApplication() != null) options.addAttribute(reportTo, request.reportToApplication());
        return client.startFlow(this, visitNumber, request, options.build());
    }

    // ---- RPCs -------------------------------------------------------------------------------------------

    /** Stops the visit so no visitor is sent: cancels the booking at the visit service and ends the job. */
    @RPC
    public RPCResult<String> stopVisit(Context context) {
        String status = visitStatus.get(context);
        if (status != null && !status.equals("BOOKING") && !status.equals(SCHEDULED)) {
            return RPCResult.of("already " + status);
        }
        return RPCResult.of("stopping", StepMovement.of(StopVisit.class, "stopped"))
                .withCancelingSteps(BookVisit.class, PollVisit.class);
    }

    // ---- Steps ------------------------------------------------------------------------------------------

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Book the home visit at the visit service."
    final class BookVisit implements Step<VisitRequest> {
        @Override public Class<VisitRequest> getInputType() { return VisitRequest.class; }

        @Override
        public StepDecision execute(Context context, VisitRequest request) {
            // Reference is stable across retries of this call and unique per run, so a reopened visit books again.
            String reference = "visit:" + context.getFlowId() + ":" + context.getRunId();
            visits.book(reference, context.getFlowId(), request.applicationNumber(), request.applicant(), request.animal());
            visitStatus.set(context, SCHEDULED);
            return StepDecision.goTo(PollVisit.class, 0);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Check the visit's status after a growing delay until it is done."
    final class PollVisit implements Step<Integer> {
        @Override public Class<Integer> getInputType() { return Integer.class; }

        @Override
        public Wait waitFor(Context context, Integer round) {
            long seconds = round == 0 ? 1 : Math.min(3600L, 5L << Math.min(round - 1, 20));
            return Wait.until(Timer.byDuration(Duration.ofSeconds(seconds)));
        }

        @Override
        public StepDecision execute(Context context, Integer round) {
            String status = visits.status(context.getFlowId());
            switch (status) {
                case "pass", "fail", "cancelled" -> {
                    visitStatus.set(context, status.toUpperCase());
                    return StepDecision.goTo(ReportVisit.class, status);
                }
                default -> {
                    return StepDecision.goTo(PollVisit.class, round + 1);
                }
            }
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Cancel the booking at the visit service so no visitor is sent."
    final class StopVisit implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepDecision execute(Context context, String reason) {
            String status = visits.cancel(context.getFlowId()); // idempotent; a finished visit keeps its result
            String outcome = switch (status) {
                case "pass", "fail" -> status;
                default -> "cancelled";
            };
            visitStatus.set(context, outcome.toUpperCase());
            return StepDecision.goTo(ReportVisit.class, outcome);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Tell the owning application, if any, how the visit ended, then finish."
    final class ReportVisit implements Step<String> {
        @Override public Class<String> getInputType() { return String.class; }

        @Override
        public StepDecision execute(Context context, String outcome) {
            String app = reportTo.get(context);
            if (app != null) {
                Client client = clientRef.get();
                AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class,
                        AdoptionApplicationFlow.flowId(app));
                try {
                    client.invokeRPC(stub::visitFinished,
                            new AdoptionApplicationFlow.VisitReport(context.getFlowId(), outcome));
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                    // The application already closed (withdrawn or declined); nothing to report to.
                }
            }
            return StepDecision.gracefulComplete(outcome);
        }
    }

    /** A visit nobody stopped for 21 days ends on its own: cancel the booking and report it as timed out. */
    @Override
    public StepDecision handleTimeout(Context context) {
        String status = visits.cancel(context.getFlowId());
        if (status.equals("pass") || status.equals("fail")) {
            visitStatus.set(context, status.toUpperCase());
            return StepDecision.goTo(ReportVisit.class, status);
        }
        visitStatus.set(context, "TIMED_OUT");
        return StepDecision.goTo(ReportVisit.class, "timed_out");
    }

    static String newRequestId() { return UUID.randomUUID().toString(); }
}
