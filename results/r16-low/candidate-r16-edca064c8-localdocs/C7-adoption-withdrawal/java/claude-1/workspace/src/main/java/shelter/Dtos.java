package shelter;

/** Wire DTOs shared by the Flows and the controller. */
public final class Dtos {
    private Dtos() {}

    public record ApplicationRequest(String applicationNumber, String applicant, String animal) {}

    public record VisitRequest(String visitNumber, String applicationNumber, String applicant, String animal) {}

    public record Decision(boolean approve, String reason) {}

    public record ActionOutcome(boolean accepted, ApplicationRecord application) {}

    public record PollInput(String visitNumber, int round) {}

    public record VisitOutcome(String visitNumber, String result) {}

    public record StopRequest(ApplicationRequest application, String visitNumber, boolean stopVisit) {}

    public record AwaitInput(long deadlineEpochSeconds, int round) {}

    /** Staff-visible state of one application. */
    public static class ApplicationRecord {
        public String applicationNumber;
        public String applicant;
        public String animal;
        /** PENDING_VISIT, AWAITING_DECISION, APPROVED, DECLINED, WITHDRAWN. */
        public String status;
        public String visitNumber;
        public boolean visitRequested;
        /** pass, fail, cancelled, expired, stopped, conflict; null while the visit is going. */
        public String visitResult;
        /** Set only when a withdrawal stopped a visit that was still going. */
        public String stoppedVisitNumber;
        public String decisionReason;

        public ApplicationRecord() {}
    }
}
