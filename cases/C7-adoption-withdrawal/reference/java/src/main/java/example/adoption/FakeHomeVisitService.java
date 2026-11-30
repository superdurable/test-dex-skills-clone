package example.adoption;

/** A fake home-visit service that returns a fixed result. */
public class FakeHomeVisitService {
    public static final String VISIT_PASSED = "pass";
    public static final String VISIT_FAILED = "fail";

    private final String fixedResult;

    public FakeHomeVisitService(final String fixedResult) {
        this.fixedResult = fixedResult;
    }

    /**
     * Books the visit and returns "pass" or "fail". The visit reference makes a repeated call for
     * the same visit book only one visitor.
     */
    public String requestHomeVisit(final String visitReference, final HomeVisitFlow.HomeVisitRequest request) {
        System.out.println("home visit " + visitReference + " for " + request.applicant() + " and " + request.animal());
        return fixedResult;
    }
}
