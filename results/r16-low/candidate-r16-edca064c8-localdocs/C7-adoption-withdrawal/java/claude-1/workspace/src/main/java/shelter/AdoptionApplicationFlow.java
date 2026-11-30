package shelter;

import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.Optional;
import java.util.function.Supplier;
import shelter.Dtos.*;

/**
 * One adoption application (Flow ID = application number): home visit, then counselor decision,
 * with withdrawal possible until the counselor has decided.
 *
 * <p>All state changes of the application record happen under the "application" Attribute lock
 * (decision RPC, withdrawal RPC, and the Step that records the visit result), so they are
 * serialized; a withdrawal that commits first beats any later visit result or decision.
 */
public class AdoptionApplicationFlow implements Flow<ApplicationRequest> {
    public static final String PENDING_VISIT = "PENDING_VISIT";
    public static final String AWAITING_DECISION = "AWAITING_DECISION";
    public static final String APPROVED = "APPROVED";
    public static final String DECLINED = "DECLINED";
    public static final String WITHDRAWN = "WITHDRAWN";

    public final Attribute<ApplicationRecord> application = Attribute.define("application", ApplicationRecord.class);

    private final Supplier<Client> client;
    private final HomeVisitFlow visitFlow;
    private final ReserveVisit reserveVisit = new ReserveVisit();
    private final StartVisit startVisit = new StartVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final RecordVisitResult recordVisitResult = new RecordVisitResult();
    private final StopVisit stopVisit = new StopVisit();
    private final CloseApplication closeApplication = new CloseApplication();

    public AdoptionApplicationFlow(Supplier<Client> client, HomeVisitFlow visitFlow) {
        this.client = client;
        this.visitFlow = visitFlow;
    }

    public static String visitNumberFor(String applicationNumber) {
        return "HV-" + applicationNumber;
    }

    /** Starts the application; the record is written atomically with the start. A repeat of the same request is a no-op. */
    public String start(Client c, ApplicationRequest req) {
        ApplicationRecord rec = new ApplicationRecord();
        rec.applicationNumber = req.applicationNumber();
        rec.applicant = req.applicant();
        rec.animal = req.animal();
        rec.status = PENDING_VISIT;
        rec.visitNumber = visitNumberFor(req.applicationNumber());
        String requestId = "start:" + req.applicationNumber() + ":" + Integer.toHexString(
                java.util.Objects.hash(req.applicant(), req.animal()));
        return c.startFlow(this, req.applicationNumber(), req,
                StartFlowOptions.newBuilder()
                        .requestId(requestId)
                        .ignoreAlreadyStarted(true)
                        .addAttribute(application, rec)
                        .build());
    }

    @Override
    public StepList<ApplicationRequest> getSteps() {
        return StepList.startStep(reserveVisit)
                .otherSteps(startVisit, pollVisit, recordVisitResult, stopVisit, closeApplication);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(application);
    }

    // ---- RPCs -------------------------------------------------------------------------------

    @RPC(lockAttributes = {"application"})
    public RPCResult<ActionOutcome> decideApplication(Context context, Decision decision) {
        ApplicationRecord rec = application.get(context);
        if (!AWAITING_DECISION.equals(rec.status)) {
            return RPCResult.of(new ActionOutcome(false, rec));
        }
        rec.status = decision.approve() ? APPROVED : DECLINED;
        rec.decisionReason = decision.reason();
        application.set(context, rec);
        return RPCResult.of(new ActionOutcome(true, rec), StepMovement.of(CloseApplication.class, rec.applicationNumber));
    }

    @RPC(lockAttributes = {"application"})
    @SuppressWarnings("unchecked")
    public RPCResult<ActionOutcome> withdrawApplication(Context context) {
        ApplicationRecord rec = application.get(context);
        if (!PENDING_VISIT.equals(rec.status) && !AWAITING_DECISION.equals(rec.status)) {
            return RPCResult.of(new ActionOutcome(false, rec)); // already decided or withdrawn
        }
        boolean visitGoing = PENDING_VISIT.equals(rec.status) && rec.visitRequested;
        rec.status = WITHDRAWN;
        if (visitGoing) {
            rec.stoppedVisitNumber = rec.visitNumber;
        }
        application.set(context, rec);
        StopRequest stop = new StopRequest(
                new ApplicationRequest(rec.applicationNumber, rec.applicant, rec.animal), rec.visitNumber, visitGoing);
        return RPCResult.of(new ActionOutcome(true, rec), StepMovement.of(StopVisit.class, stop))
                .withCancelingSteps(ReserveVisit.class, StartVisit.class, PollVisit.class, RecordVisitResult.class);
    }

    // ---- Steps ------------------------------------------------------------------------------

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Mark that the home visit is being requested, unless the application was withdrawn."
    final class ReserveVisit implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(application)).build();
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest req) {
            ApplicationRecord rec = application.get(context);
            if (!PENDING_VISIT.equals(rec.status)) {
                return StepDecision.deadEnd();
            }
            rec.visitRequested = true;
            application.set(context, rec);
            return StepDecision.goTo(StartVisit.class, req);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Start the home visit job under its own visit number."
    final class StartVisit implements Step<ApplicationRequest> {
        @Override
        public Class<ApplicationRequest> getInputType() {
            return ApplicationRequest.class;
        }

        @Override
        public StepDecision execute(Context context, ApplicationRequest req) {
            String visitNumber = visitNumberFor(req.applicationNumber());
            if (!claimVisit(req, visitNumber)) {
                return StepDecision.goTo(RecordVisitResult.class, new VisitOutcome(visitNumber, "conflict"));
            }
            return StepDecision.goTo(PollVisit.class, new PollInput(visitNumber, 0));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Wait, then read how the home visit job ended."
    final class PollVisit implements Step<PollInput> {
        @Override
        public Class<PollInput> getInputType() {
            return PollInput.class;
        }

        @Override
        public Wait waitFor(Context context, PollInput in) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(Math.min(60L, 1L << Math.min(in.round(), 20)))));
        }

        @Override
        public StepDecision execute(Context context, PollInput in) {
            Client c = client.get();
            FlowInfo info;
            try {
                info = c.describeFlow(in.visitNumber());
            } catch (FlowNotFoundException gone) {
                return StepDecision.goTo(RecordVisitResult.class, new VisitOutcome(in.visitNumber(), "stopped"));
            }
            if (info.getStatus() == FlowStatus.RUNNING) {
                return StepDecision.goTo(PollVisit.class, new PollInput(in.visitNumber(), in.round() + 1));
            }
            String result = "stopped"; // closed without a result: failed, terminated or cancelled from outside
            if (info.getStatus() == FlowStatus.COMPLETED) {
                result = c.getAttributes(in.visitNumber(), visitFlow.visitResult).get(visitFlow.visitResult).orElse("stopped");
            }
            return StepDecision.goTo(RecordVisitResult.class, new VisitOutcome(in.visitNumber(), result));
        }
    }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Record the visit result: a pass awaits the counselor, anything else declines."
    final class RecordVisitResult implements Step<VisitOutcome> {
        @Override
        public Class<VisitOutcome> getInputType() {
            return VisitOutcome.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(application)).build();
        }

        @Override
        public StepDecision execute(Context context, VisitOutcome outcome) {
            ApplicationRecord rec = application.get(context);
            if (!PENDING_VISIT.equals(rec.status)) {
                return StepDecision.deadEnd(); // withdrawn first: the withdrawal wins
            }
            rec.visitResult = outcome.result();
            if ("pass".equals(outcome.result())) {
                rec.status = AWAITING_DECISION;
                application.set(context, rec);
                return StepDecision.deadEnd();
            }
            rec.status = DECLINED;
            rec.decisionReason = "home visit " + outcome.result();
            application.set(context, rec);
            return StepDecision.gracefulComplete(DECLINED);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Stop the home visit so no visitor is sent, then close the withdrawn application."
    final class StopVisit implements Step<StopRequest> {
        @Override
        public Class<StopRequest> getInputType() {
            return StopRequest.class;
        }

        @Override
        public StepDecision execute(Context context, StopRequest stop) {
            if (stop.stopVisit()) {
                String visitNumber = stop.visitNumber();
                Client c = client.get();
                // Make sure the visit job exists (a cancelled start may or may not have gone out), and is ours.
                if (claimVisit(stop.application(), visitNumber)) {
                    try {
                        c.invokeRPC(c.newRpcStub(HomeVisitFlow.class, visitNumber)::cancelVisit, "application withdrawn");
                    } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
                        // Already ended or ending.
                    }
                    // Wait until the visit job has really cancelled the booking; throwing retries this Step.
                    c.waitForFlow(visitNumber, Duration.ofSeconds(20));
                }
            }
            return StepDecision.gracefulComplete(WITHDRAWN);
        }
    }

    // dex:group group-id:decision group-label:"Decision"
    // dex:explanation text:"Close the application after the counselor decision."
    final class CloseApplication implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(Context context, String applicationNumber) {
            return StepDecision.gracefulComplete(application.get(context).status);
        }
    }

    // ---- helpers ----------------------------------------------------------------------------

    /**
     * Starts the visit job for this application with a stable request ID (a repeat is a no-op).
     * Returns false when the visit number is already used by someone else's visit.
     */
    private boolean claimVisit(ApplicationRequest req, String visitNumber) {
        Client c = client.get();
        try {
            c.startFlow(visitFlow, visitNumber,
                    new VisitRequest(visitNumber, req.applicationNumber(), req.applicant(), req.animal()),
                    StartFlowOptions.newBuilder()
                            .requestId("visit-start:" + req.applicationNumber())
                            .ignoreAlreadyStarted(true)
                            .addAttribute(visitFlow.applicationNumber, req.applicationNumber())
                            .build());
            return true;
        } catch (FlowAlreadyStartedException exists) {
            Optional<String> owner = c.getAttributes(visitNumber, visitFlow.applicationNumber).get(visitFlow.applicationNumber);
            return owner.isPresent() && owner.get().equals(req.applicationNumber());
        }
    }
}
