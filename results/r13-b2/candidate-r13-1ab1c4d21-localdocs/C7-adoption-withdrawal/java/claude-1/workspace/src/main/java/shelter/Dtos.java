package shelter;

/** Wire types shared by the Flows and the controller. */
public final class Dtos {
    private Dtos() {}

    /** Start input of AdoptionApplicationFlow. */
    public record ApplicationRequest(String applicationNumber, String applicant, String animal) {}

    /** Start input of HomeVisitFlow. reportToApplication is set only when an application started the visit. */
    public record VisitRequest(String visitNumber, String applicationNumber, String applicant, String animal,
                               String reportToApplication)
            implements VisitServiceClient.VisitRequestView {}

    /** Reported by a home visit to its application. result: pass, fail, cancelled or expired. */
    public record VisitResult(String visitNumber, String result) {}

    public record Decision(boolean approve, String counselor, String note) {}

    public record Withdrawal(String reason) {}

    /** Answer of every write RPC: accepted tells whether the call changed the application. */
    public record RpcOutcome(boolean accepted, String status, String message) {}

    public record ApplicationState(String applicationNumber, String applicant, String animal, String status,
                                   String visitNumber, String visitResult, String stoppedVisitNumber,
                                   String decisionBy, String decisionNote, String reason, String flowStatus) {}

    public record VisitState(String visitNumber, String status, String result, String applicationNumber,
                             String flowStatus) {}
}
