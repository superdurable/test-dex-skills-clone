package example.adoption;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StopFlowOptions;
import io.superdurable.dex.StopType;
import io.superdurable.dex.SubFlow;
import io.superdurable.dex.SubFlowOptions;
import io.superdurable.dex.SubFlowReusePolicy;
import io.superdurable.dex.Wait;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.time.Duration;
import java.util.List;
import java.util.function.Supplier;

/** One adoption application: home visit as a SubFlow, then the counselor; the applicant may withdraw. */
public class AdoptionApplicationFlow implements Flow<AdoptionApplicationFlow.AdoptionApplication> {
    /** A home visit that nobody stops ends on its own after 21 days. */
    public static final Duration HOME_VISIT_TIMEOUT = Duration.ofDays(21);

    private static final String WITHDRAWN_PREFIX = "application withdrawn: ";

    public static final String STATUS_VISITING = "visiting";
    public static final String STATUS_AWAITING_COUNSELOR = "awaiting-counselor";
    public static final String STATUS_APPROVED = "approved";
    public static final String STATUS_DECLINED = "declined";
    public static final String STATUS_WITHDRAWN = "withdrawn";

    public record AdoptionApplication(String applicationNumber, String applicant, String animal) {
    }

    public record CounselorDecision(boolean approve, String note) {
    }

    public record AdoptionOutcome(String outcome, String note) {
    }

    public static final Attribute<String> applicationStatus =
            Attribute.define("applicationStatus", String.class);
    public static final Attribute<String> stoppedVisitFlowId =
            Attribute.define("stoppedVisitFlowId", String.class);
    public static final Channel<String> applicationWithdrawn =
            Channel.define("applicationWithdrawn", String.class);
    public static final Channel<CounselorDecision> counselorDecided =
            Channel.define("counselorDecided", CounselorDecision.class);

    private final OpenApplication openApplication = new OpenApplication();
    private final RunHomeVisit runHomeVisit;
    private final AwaitCounselorDecision awaitCounselorDecision = new AwaitCounselorDecision();
    private final CloseDeclined closeDeclined = new CloseDeclined();

    /**
     * @param clientProvider returns the Client that stops the visit; it is called only in execute
     */
    public AdoptionApplicationFlow(final Supplier<Client> clientProvider) {
        this.runHomeVisit = new RunHomeVisit(clientProvider);
    }

    @Override
    public StepList<AdoptionApplication> getSteps() {
        return StepList.startStep(openApplication)
                .otherSteps(runHomeVisit, awaitCounselorDecision, closeDeclined);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                applicationStatus, stoppedVisitFlowId, applicationWithdrawn, counselorDecided);
    }

    /** Withdraws the application; it changes nothing once the counselor has decided. */
    @RPC
    public void withdrawApplication(final Context context, final String reason) {
        applicationWithdrawn.publish(context, reason);
    }

    /** Records the counselor's approval or decline. */
    @RPC
    public void decideApplication(final Context context, final CounselorDecision decision) {
        counselorDecided.publish(context, decision);
    }

    // dex:group group-id:intake group-label:"Intake"
    // dex:explanation text:"Record that the application is waiting for its home visit."
    static final class OpenApplication implements Step<AdoptionApplication> {
        @Override
        public Class<AdoptionApplication> getInputType() {
            return AdoptionApplication.class;
        }

        @Override
        public StepDecision execute(final Context context, final AdoptionApplication application) {
            applicationStatus.set(context, STATUS_VISITING);
            return StepDecision.goTo(RunHomeVisit.class, application);
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Run the home visit job, or stop it when the applicant withdraws first."
    static final class RunHomeVisit implements Step<AdoptionApplication> {
        private final Supplier<Client> clientProvider;

        RunHomeVisit(final Supplier<Client> clientProvider) {
            this.clientProvider = clientProvider;
        }

        @Override
        public Class<AdoptionApplication> getInputType() {
            return AdoptionApplication.class;
        }

        @Override
        public Wait waitFor(final Context context, final AdoptionApplication application) {
            final HomeVisitFlow.HomeVisitRequest request = new HomeVisitFlow.HomeVisitRequest(
                    application.applicationNumber(), application.applicant(), application.animal());
            // The withdrawal comes first: it wins when both are ready.
            return Wait.anyOf(
                    applicationWithdrawn.forOne(),
                    SubFlow.run(HomeVisitFlow.class, request, SubFlowOptions.newBuilder()
                            .timeout(HOME_VISIT_TIMEOUT)
                            .reusePolicy(SubFlowReusePolicy.RESTART_IF_PREVIOUS_EXITS_ABNORMALLY)
                            .build()));
        }

        @Override
        public StepDecision execute(final Context context, final AdoptionApplication application) {
            final List<String> reasons = applicationWithdrawn.getConditionResults(context);
            if (!reasons.isEmpty()) {
                final String visitFlowId = SubFlow.getFlowId(context);
                stopHomeVisit(visitFlowId);
                stoppedVisitFlowId.set(context, visitFlowId);
                applicationStatus.set(context, STATUS_WITHDRAWN);
                return StepDecision.forceFail(WITHDRAWN_PREFIX + reasons.get(0));
            }
            final FlowResult visit = SubFlow.getConditionResults(context);
            if (visit.getStatus() != FlowStatus.COMPLETED) {
                return StepDecision.goTo(
                        CloseDeclined.class, "home visit ended without a result (" + visit.getStatus() + ")");
            }
            if (!FakeHomeVisitService.VISIT_PASSED.equals(visit.getSingleOutput(String.class))) {
                return StepDecision.goTo(CloseDeclined.class, "home visit failed");
            }
            applicationStatus.set(context, STATUS_AWAITING_COUNSELOR);
            return StepDecision.goTo(AwaitCounselorDecision.class, FakeHomeVisitService.VISIT_PASSED);
        }

        /** Stops the visit so no visitor is sent; a missing or closed visit counts as stopped. */
        private void stopHomeVisit(final String visitFlowId) {
            try {
                clientProvider.get().stopFlow(visitFlowId,
                        new StopFlowOptions(StopType.CANCEL, "adoption application withdrawn"));
            } catch (final FlowNotFoundException
                    | FlowNotActiveOrNotFoundException
                    | FlowClosingException alreadyStopped) {
                // The visit is already gone or closing.
            }
        }
    }

    // dex:group group-id:counselor group-label:"Counselor"
    // dex:explanation text:"Wait for the counselor's decision or a withdrawal, whichever comes first."
    static final class AwaitCounselorDecision implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(final Context context, final String visitResult) {
            // The withdrawal comes first: it wins when both are ready.
            return Wait.anyOf(applicationWithdrawn.forOne(), counselorDecided.forOne());
        }

        @Override
        public StepDecision execute(final Context context, final String visitResult) {
            final List<String> reasons = applicationWithdrawn.getConditionResults(context);
            if (!reasons.isEmpty()) {
                applicationStatus.set(context, STATUS_WITHDRAWN);
                return StepDecision.forceFail(WITHDRAWN_PREFIX + reasons.get(0));
            }
            final CounselorDecision decision = counselorDecided.getConditionResults(context).get(0);
            final String outcome = decision.approve() ? STATUS_APPROVED : STATUS_DECLINED;
            applicationStatus.set(context, outcome);
            return StepDecision.gracefulComplete(new AdoptionOutcome(outcome, decision.note()));
        }
    }

    // dex:group group-id:decline group-label:"Declined"
    // dex:explanation text:"Decline the application because the home visit did not pass."
    static final class CloseDeclined implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String reason) {
            applicationStatus.set(context, STATUS_DECLINED);
            return StepDecision.gracefulComplete(new AdoptionOutcome(STATUS_DECLINED, reason));
        }
    }
}
