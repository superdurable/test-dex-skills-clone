package shelter.adoption;

/** The external visit service. */
public interface VisitService {
    String PENDING = "PENDING";
    String PASSED = "PASSED";
    String FAILED = "FAILED";

    /** Returns PENDING, PASSED or FAILED for the visit. */
    String getVisitResult(String visitNumber);

    /** Stand-in used by the application: a fixed result, the visit passes. */
    static VisitService fixed() {
        return visitNumber -> PASSED;
    }
}
