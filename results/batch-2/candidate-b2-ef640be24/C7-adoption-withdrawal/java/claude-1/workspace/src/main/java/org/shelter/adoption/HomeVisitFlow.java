package org.shelter.adoption;

import io.superdurable.dex.*;
import java.time.Duration;
import java.util.Optional;

/**
 * One home visit. The Flow ID is the visit number. The visit team and partner shelters start,
 * look up and stop it by that number; adoption applications start it the same way.
 * Output: PASSED, FAILED or TIMED_OUT.
 */
public class HomeVisitFlow implements Flow<HomeVisitFlow.VisitRequest> {
    public static final Duration VISIT_DEADLINE = Duration.ofDays(21);
    private static final Duration POLL_INTERVAL = Duration.ofSeconds(30);

    public record VisitRequest(String applicant, String animal, String applicationNumber) {}

    public record VisitState(String visitNumber, String status, String applicant, String animal,
                             String applicationNumber) {}

    public final Attribute<String> visitStatus = Attribute.define("visit-status", String.class);
    public final Attribute<String> visitApplicant = Attribute.define("visit-applicant", String.class);
    public final Attribute<String> visitAnimal = Attribute.define("visit-animal", String.class);
    public final Attribute<String> visitApplicationNumber =
            Attribute.define("visit-application-number", String.class);

    private final VisitService visitService;
    private final BeginVisit beginVisit = new BeginVisit();
    private final AskVisitService askVisitService = new AskVisitService();
    private final EnforceVisitDeadline enforceVisitDeadline = new EnforceVisitDeadline();

    public HomeVisitFlow(VisitService visitService) {
        this.visitService = visitService;
    }

    @Override
    public StepList<VisitRequest> getSteps() {
        return StepList.startStep(beginVisit).otherSteps(askVisitService, enforceVisitDeadline);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitStatus, visitApplicant, visitAnimal, visitApplicationNumber);
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Record the visit request and start waiting for the result and the 21-day limit."
    final class BeginVisit implements Step<VisitRequest> {
        @Override
        public Class<VisitRequest> getInputType() {
            return VisitRequest.class;
        }

        @Override
        public StepDecision execute(Context context, VisitRequest request) {
            visitStatus.set(context, "IN_PROGRESS");
            visitApplicant.set(context, request.applicant());
            visitAnimal.set(context, request.animal());
            if (request.applicationNumber() != null) {
                visitApplicationNumber.set(context, request.applicationNumber());
            }
            return StepDecision.goToMany(
                    StepMovement.of(AskVisitService.class, request),
                    StepMovement.of(EnforceVisitDeadline.class, request));
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Ask the visit service for the result until it answers pass or fail."
    final class AskVisitService implements Step<VisitRequest> {
        @Override
        public Class<VisitRequest> getInputType() {
            return VisitRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(VISIT_DEADLINE.plusDays(1))
                    .executeRetry(RetryPolicy.newBuilder().maximumAttempts(3).build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, VisitRequest request) {
            while (!context.isCancellationRequested()) {
                Optional<String> result = Optional.empty();
                try {
                    result = visitService.fetchVisitResult(context.getFlowId());
                } catch (RuntimeException unavailable) {
                    // The service is down for now; the 21-day limit still bounds the wait.
                }
                if (result.isPresent()) {
                    String outcome = "PASS".equals(result.get()) ? "PASSED" : "FAILED";
                    visitStatus.set(context, outcome);
                    return StepDecision.forceComplete(outcome);
                }
                context.recordHeartbeat(0);
                try {
                    Thread.sleep(POLL_INTERVAL.toMillis());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return StepDecision.deadEnd();
                }
            }
            return StepDecision.deadEnd();
        }
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"End the visit as timed out when 21 days pass without a result."
    final class EnforceVisitDeadline implements Step<VisitRequest> {
        @Override
        public Class<VisitRequest> getInputType() {
            return VisitRequest.class;
        }

        @Override
        public Wait waitFor(Context context, VisitRequest request) {
            return Wait.until(Timer.byDuration(VISIT_DEADLINE, "visit-deadline"));
        }

        @Override
        public StepDecision execute(Context context, VisitRequest request) {
            visitStatus.set(context, "TIMED_OUT");
            return StepDecision.forceComplete("TIMED_OUT");
        }
    }

    @RPC
    public RPCResult<VisitState> getVisitState(Context context) {
        return RPCResult.of(new VisitState(context.getFlowId(), visitStatus.get(context),
                visitApplicant.get(context), visitAnimal.get(context), visitApplicationNumber.get(context)));
    }
}
