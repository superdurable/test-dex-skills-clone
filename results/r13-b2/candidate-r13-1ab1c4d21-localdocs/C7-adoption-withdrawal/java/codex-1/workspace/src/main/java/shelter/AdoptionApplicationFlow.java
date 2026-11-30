package shelter;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import java.time.Duration;

public class AdoptionApplicationFlow implements Flow<AdoptionApplicationFlow.Application> {
    public record Application(String applicationNumber, String applicant, String animal) {
        public String visitNumber() { return "adoption-" + applicationNumber; }
    }

    public enum Stage {
        HOME_VISIT, COUNSELOR_REVIEW, APPROVED, DECLINED, WITHDRAWN;

        public boolean finished() {
            return this == APPROVED || this == DECLINED || this == WITHDRAWN;
        }
    }

    public enum Decision { APPROVE, DECLINE }
    public enum Receipt { ACCEPTED, ALREADY_RECEIVED, ALREADY_CLOSED, NOT_IN_REVIEW }

    public record Progress(Stage status, String visitRunId, Decision pendingDecision, String reason,
                           boolean visitStopPending, String stoppedVisitNumber) {}
    public record State(Application application, String visitNumber, Progress progress) {}
    record VisitLink(String runId, String error) {}

    private static final String PROGRESS = "application-progress";
    private final Attribute<Application> application = Attribute.define("application", Application.class);
    private final Attribute<Progress> progress = Attribute.define(PROGRESS, Progress.class);
    private final StartVisit startVisit = new StartVisit();
    private final LinkVisit linkVisit = new LinkVisit();
    private final ReadVisitResult readVisitResult = new ReadVisitResult();
    private final ApplyVisitResult applyVisitResult = new ApplyVisitResult();
    private final SettleApplication settleApplication = new SettleApplication();
    private final StopLinkedVisit stopLinkedVisit = new StopLinkedVisit();
    private final ConfirmVisitStop confirmVisitStop = new ConfirmVisitStop();
    private final VisitJobs visits;
    private final Duration pollInterval;

    AdoptionApplicationFlow(VisitJobs visits, Duration pollInterval) {
        this.visits = visits;
        this.pollInterval = pollInterval;
    }

    static String id(String number) {
        return "application-" + number;
    }

    StartFlowOptions options(Application input, String requestId) {
        return StartFlowOptions.newBuilder().requestId(requestId).ignoreAlreadyStarted(true)
                .addAttribute(application, input)
                .addAttribute(progress, new Progress(Stage.HOME_VISIT, null, null, null, false, null))
                .build();
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(application, progress);
    }

    @Override
    public StepList<Application> getSteps() {
        return StepList.startStep(startVisit).otherSteps(linkVisit, readVisitResult, applyVisitResult,
                settleApplication, stopLinkedVisit, confirmVisitStop);
    }

    State readApplication(Client client, String flowId) {
        var values = client.getAttributes(flowId, application, progress);
        Application input = values.get(application).orElseThrow();
        return new State(input, input.visitNumber(), values.get(progress).orElseThrow());
    }

    @RPC(lockAttributes = PROGRESS)
    public RPCResult<Receipt> submitDecision(Context context, Decision decision) {
        Progress current = progress.get(context);
        if (current.status().finished()) return RPCResult.of(Receipt.ALREADY_CLOSED);
        if (current.status() != Stage.COUNSELOR_REVIEW) return RPCResult.of(Receipt.NOT_IN_REVIEW);
        if (current.pendingDecision() != null) return RPCResult.of(Receipt.ALREADY_RECEIVED);
        progress.set(context, new Progress(current.status(), current.visitRunId(), decision,
                "COUNSELOR_DECISION", false, null));
        return RPCResult.of(Receipt.ACCEPTED, StepMovement.of(SettleApplication.class, null));
    }

    @RPC(lockAttributes = PROGRESS)
    @SuppressWarnings("unchecked")
    public RPCResult<Receipt> withdraw(Context context) {
        Progress current = progress.get(context);
        if (current.status().finished()) return RPCResult.of(Receipt.ALREADY_CLOSED);
        boolean needsStop = current.status() == Stage.HOME_VISIT && current.pendingDecision() == null;
        progress.set(context, new Progress(Stage.WITHDRAWN, current.visitRunId(), null,
                "APPLICANT_WITHDRAWAL", needsStop, null));

        if (needsStop && current.visitRunId() == null) {
            // Leave launch and linking active so any accepted visit start can be reconciled.
            return RPCResult.of(Receipt.ACCEPTED);
        }
        if (needsStop) {
            return RPCResult.of(Receipt.ACCEPTED, StepMovement.of(StopLinkedVisit.class, current.visitRunId()))
                    .withCancelingSteps(ReadVisitResult.class, ApplyVisitResult.class);
        }
        return RPCResult.of(Receipt.ACCEPTED, StepMovement.of(SettleApplication.class, null))
                .withCancelingSteps(SettleApplication.class);
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Start the application’s separately tracked visit with a stable Dex request ID."
    final class StartVisit implements Step<Application> {
        public Class<Application> getInputType() { return Application.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public StepDecision execute(Context context, Application input) {
            var visit = new HomeVisitFlow.Visit(input.visitNumber(), input.applicationNumber(),
                    input.applicant(), input.animal());
            try {
                String runId = visits.start(visit, "adoption-start-" + context.getRunId(), false);
                return StepDecision.goTo(LinkVisit.class, new VisitLink(runId, null));
            } catch (FlowAlreadyStartedException conflict) {
                return StepDecision.goTo(LinkVisit.class, new VisitLink(null, "VISIT_NUMBER_CONFLICT"));
            }
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Link the accepted run and send any withdrawal that arrived during launch to cleanup."
    final class LinkVisit implements Step<VisitLink> {
        public Class<VisitLink> getInputType() { return VisitLink.class; }
        public StepOptions getStepOptions() {
            return FlowOptions.stateChange().addExecuteLock(AttributeLock.of(progress)).build();
        }

        public StepDecision execute(Context context, VisitLink link) {
            Progress current = progress.get(context);
            if (current.status() == Stage.WITHDRAWN) {
                progress.set(context, new Progress(Stage.WITHDRAWN, link.runId(), null, current.reason(),
                        link.runId() != null, null));
                if (link.runId() == null) return StepDecision.forceComplete(Stage.WITHDRAWN);
                return StepDecision.goTo(StopLinkedVisit.class, link.runId());
            }
            if (link.error() != null) {
                progress.set(context, new Progress(Stage.HOME_VISIT, null, Decision.DECLINE,
                        link.error(), false, null));
                return StepDecision.goTo(SettleApplication.class, null);
            }
            progress.set(context, new Progress(Stage.HOME_VISIT, link.runId(), null, null, false, null));
            return StepDecision.goTo(ReadVisitResult.class, link.runId());
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Read the result of the linked visit run by visit number and run ID."
    final class ReadVisitResult implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public Wait waitFor(Context context, String runId) {
            return Wait.until(Timer.byDuration(pollInterval, "application-visit-poll"));
        }

        public StepDecision execute(Context context, String runId) {
            HomeVisitFlow.Stage result = visits.read(application.get(context).visitNumber(), runId).status();
            if (!result.finished()) return StepDecision.goTo(ReadVisitResult.class, runId);
            return StepDecision.goTo(ApplyVisitResult.class, result);
        }
    }

    // dex:group group-id:home-visit group-label:"Home visit"
    // dex:explanation text:"Open counselor review after a pass or propose a decline for any other result."
    final class ApplyVisitResult implements Step<HomeVisitFlow.Stage> {
        public Class<HomeVisitFlow.Stage> getInputType() { return HomeVisitFlow.Stage.class; }
        public StepOptions getStepOptions() {
            return FlowOptions.stateChange().addExecuteLock(AttributeLock.of(progress)).build();
        }

        public StepDecision execute(Context context, HomeVisitFlow.Stage result) {
            Progress current = progress.get(context);
            if (current.status() != Stage.HOME_VISIT) return StepDecision.deadEnd();
            if (result == HomeVisitFlow.Stage.PASS) {
                progress.set(context, new Progress(Stage.COUNSELOR_REVIEW, current.visitRunId(),
                        null, null, false, null));
                return StepDecision.deadEnd();
            }
            progress.set(context, new Progress(Stage.HOME_VISIT, current.visitRunId(), Decision.DECLINE,
                    "VISIT_" + result.name(), false, null));
            return StepDecision.goTo(SettleApplication.class, null);
        }
    }

    // dex:group group-id:decision group-label:"Application decision"
    // dex:explanation text:"Close the decision window and commit the outcome under the withdrawal lock."
    final class SettleApplication implements Step<Void> {
        public Class<Void> getInputType() { return Void.class; }
        public StepOptions getStepOptions() {
            return FlowOptions.stateChange().addExecuteLock(AttributeLock.of(progress)).build();
        }

        public Wait waitFor(Context context, Void input) {
            if (progress.get(context).status() == Stage.WITHDRAWN) return Wait.skipImmediately();
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1), "decision-window"));
        }

        public StepDecision execute(Context context, Void input) {
            Progress current = progress.get(context);
            if (current.status() == Stage.WITHDRAWN) return StepDecision.forceComplete(Stage.WITHDRAWN);
            Stage outcome = current.pendingDecision() == Decision.APPROVE ? Stage.APPROVED : Stage.DECLINED;
            progress.set(context, new Progress(outcome, current.visitRunId(), null,
                    current.reason(), false, null));
            return StepDecision.forceComplete(outcome);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Request stop of the exact linked visit run."
    final class StopLinkedVisit implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public StepDecision execute(Context context, String runId) {
            visits.stop(application.get(context).visitNumber(), runId);
            return StepDecision.goTo(ConfirmVisitStop.class, runId);
        }
    }

    // dex:group group-id:withdrawal group-label:"Withdrawal"
    // dex:explanation text:"Keep the stopped visit number after the visit service confirms cancellation."
    final class ConfirmVisitStop implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepOptions getStepOptions() { return FlowOptions.externalWork().build(); }

        public Wait waitFor(Context context, String runId) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(1), "confirm-visit-stop"));
        }

        public StepDecision execute(Context context, String runId) {
            String visitNumber = application.get(context).visitNumber();
            HomeVisitFlow.Stage result = visits.read(visitNumber, runId).status();
            if (!result.finished()) return StepDecision.goTo(ConfirmVisitStop.class, runId);
            boolean cancelled = result == HomeVisitFlow.Stage.CANCELLED || result == HomeVisitFlow.Stage.TIMED_OUT;
            progress.set(context, new Progress(Stage.WITHDRAWN, runId, null, "APPLICANT_WITHDRAWAL",
                    false, cancelled ? visitNumber : null));
            return StepDecision.forceComplete(Stage.WITHDRAWN);
        }
    }
}
