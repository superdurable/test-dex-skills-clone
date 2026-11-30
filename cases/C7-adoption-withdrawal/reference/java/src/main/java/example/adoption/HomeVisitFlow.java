package example.adoption;

import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;

/**
 * One home visit, its own tracked job with its own visit number (Flow ID). Started by an adoption
 * application as a SubFlow, or directly by a partner shelter.
 */
public class HomeVisitFlow implements Flow<HomeVisitFlow.HomeVisitRequest> {
    /** The start input of one home visit. */
    public record HomeVisitRequest(String applicationNumber, String applicant, String animal) {
    }

    private final RequestHomeVisit requestHomeVisit;

    public HomeVisitFlow(final FakeHomeVisitService visits) {
        this.requestHomeVisit = new RequestHomeVisit(visits);
    }

    @Override
    public StepList<HomeVisitRequest> getSteps() {
        return StepList.startStep(requestHomeVisit);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of();
    }

    // dex:group group-id:visit group-label:"Home visit"
    // dex:explanation text:"Ask the visit service for the home visit result and finish with pass or fail."
    static final class RequestHomeVisit implements Step<HomeVisitRequest> {
        private final FakeHomeVisitService visits;

        RequestHomeVisit(final FakeHomeVisitService visits) {
            this.visits = visits;
        }

        @Override
        public Class<HomeVisitRequest> getInputType() {
            return HomeVisitRequest.class;
        }

        @Override
        public StepDecision execute(final Context context, final HomeVisitRequest request) {
            // The visit number is the Flow ID, so a retried call books the same visit.
            final String result = visits.requestHomeVisit(context.getFlowId(), request);
            return StepDecision.gracefulComplete(result);
        }
    }
}
