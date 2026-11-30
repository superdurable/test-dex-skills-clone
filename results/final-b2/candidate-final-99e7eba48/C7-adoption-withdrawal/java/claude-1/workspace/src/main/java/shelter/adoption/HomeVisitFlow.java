package shelter.adoption;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.time.Duration;
import java.util.function.Supplier;
import shelter.adoption.Dtos.VisitReport;
import shelter.adoption.Dtos.VisitRequest;

/**
 * One home visit. Flow ID = visit number, so the visit team and partner shelters look it up,
 * retry it and stop it by that number. It asks the visit service for the result and, when it
 * belongs to an application, reports the outcome to it. It ends on its own after 21 days.
 */
public class HomeVisitFlow implements Flow<VisitRequest> {
    public static final Duration VISIT_LIMIT = Duration.ofDays(21);
    public static final String TIMED_OUT = "TIMED_OUT";
    private static final Duration POLL_INTERVAL = Duration.ofMinutes(5);

    public final Attribute<VisitRequest> visitRequest = Attribute.define("visit-request", VisitRequest.class);
    /** PASSED, FAILED or TIMED_OUT. Absent while the visit is open. */
    public final Attribute<String> visitOutcome = Attribute.define("visit-outcome", String.class);

    private final VisitService visitService;
    private final Supplier<Client> client;
    private final CheckVisitWithService checkVisitWithService = new CheckVisitWithService();
    private final RecordVisitOutcome recordVisitOutcome = new RecordVisitOutcome();
    private final ReportVisitOutcome reportVisitOutcome = new ReportVisitOutcome();

    public HomeVisitFlow(VisitService visitService, Supplier<Client> client) {
        this.visitService = visitService;
        this.client = client;
    }

    /** The one way to start a visit, so every entry point uses the same ID, request ID and 21 day limit. */
    public String startVisit(Client c, VisitRequest request) {
        return c.startFlow(this, request.visitNumber(), request, StartFlowOptions.newBuilder()
                .requestId("start-visit:" + request.visitNumber())
                .ignoreAlreadyStarted(true)
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .timeout(VISIT_LIMIT)
                .build());
    }

    @Override
    public StepList<VisitRequest> getSteps() {
        return StepList.startStep(checkVisitWithService).otherSteps(recordVisitOutcome, reportVisitOutcome);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitRequest, visitOutcome);
    }

    /** The visit ends by itself after 21 days; the application treats that as not passed. */
    @Override
    public StepDecision handleTimeout(Context context) {
        visitOutcome.set(context, TIMED_OUT);
        return StepDecision.forceFail("home visit not finished within 21 days");
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Ask the visit service for the visit result until it is pass or fail."
    final class CheckVisitWithService implements Step<VisitRequest> {
        @Override
        public Class<VisitRequest> getInputType() {
            return VisitRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(VISIT_LIMIT.plusDays(1))
                    .heartbeatTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .totalDuration(VISIT_LIMIT.plusDays(2))
                            .build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, VisitRequest request) {
            visitRequest.set(context, request);
            while (true) {
                if (context.isCancellationRequested()) {
                    return StepDecision.deadEnd();
                }
                String result = visitService.getVisitResult(request.visitNumber());
                if (VisitService.PASSED.equals(result) || VisitService.FAILED.equals(result)) {
                    return StepDecision.goTo(RecordVisitOutcome.class,
                            new VisitReport(request.visitNumber(), result));
                }
                context.recordHeartbeat(request.visitNumber());
                try {
                    Thread.sleep(POLL_INTERVAL.toMillis());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return StepDecision.deadEnd();
                }
            }
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Store the visit outcome so staff and the application can read it."
    final class RecordVisitOutcome implements Step<VisitReport> {
        @Override
        public Class<VisitReport> getInputType() {
            return VisitReport.class;
        }

        @Override
        public StepDecision execute(Context context, VisitReport report) {
            visitOutcome.set(context, report.outcome());
            return StepDecision.goTo(ReportVisitOutcome.class, report);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Tell the owning application the visit outcome, if the visit belongs to one."
    final class ReportVisitOutcome implements Step<VisitReport> {
        @Override
        public Class<VisitReport> getInputType() {
            return VisitReport.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofSeconds(30))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, VisitReport report) {
            VisitRequest request = visitRequest.get(context);
            if (request != null && request.applicationNumber() != null) {
                Client c = client.get();
                AdoptionApplicationFlow stub =
                        c.newRpcStub(AdoptionApplicationFlow.class, request.applicationNumber());
                try {
                    c.invokeRPC(stub::reportVisitOutcome, report);
                } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException closed) {
                    // The application is already closed (for example withdrawn); nothing to report.
                }
            }
            return StepDecision.gracefulComplete(report.outcome());
        }
    }
}
