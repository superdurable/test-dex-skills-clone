package shelter.adoption;

/** Wire types shared by both Flows and the controller. Property names are durable. */
public final class Dtos {
    private Dtos() {}

    /** Start input of an adoption application. */
    public record ApplicationRequest(String applicationNumber, String applicant, String animal) {}

    /** Start input of a home visit. applicationNumber is null for visits started directly (partner shelters). */
    public record VisitRequest(String visitNumber, String applicationNumber, String applicant, String animal) {}

    /** The visit a waiting application step is following. */
    public record VisitRef(String visitNumber) {}

    /** Visit outcome reported from a visit to its application. outcome is PASSED, FAILED. */
    public record VisitReport(String visitNumber, String outcome) {}

    /** The adoption counselor's decision. */
    public record CounselorDecision(boolean approve, String counselor, String note) {}

    /** Result of an action RPC: ACCEPTED, or NO_CHANGE/NOT_READY with the current status. */
    public record ActionResult(String result, String status) {}

    /** Completion output of an application. */
    public record ApplicationOutcome(String applicationNumber, String status) {}

    /** Staff view of an application. */
    public record ApplicationView(String applicationNumber, String applicant, String animal, String status,
                                  String visitNumber, String visitOutcome, String stoppedVisitNumber,
                                  String closingReason, String counselor) {}

    /** Staff view of a home visit. */
    public record VisitView(String visitNumber, String applicationNumber, String state, String outcome) {}
}
