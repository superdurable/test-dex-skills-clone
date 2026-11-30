package com.shelter.adoption;

/** Wire types shared by the flows and the controller. */
public final class Dtos {
    private Dtos() {}

    /** Start input of a home visit job. applicationNumber/applicant/animal are empty for partner-started visits. */
    public record HomeVisitRequest(String visitNumber, String applicationNumber, String applicant, String animal) {}

    public record VisitPoll(HomeVisitRequest request, int round) {}

    public record VisitStop(String reason) {}

    public record VisitStopResult(String outcome) {}

    public record VisitView(String visitNumber, String applicationNumber, String flowStatus, String visitStatus) {}

    /** Start input of an adoption application. */
    public record AdoptionRequest(String applicationNumber, String applicant, String animal) {}

    public record VisitWatch(String applicationNumber, int round) {}

    public record VisitOutcome(String applicationNumber, String visitResult) {}

    public record WithdrawTask(String applicationNumber, boolean stopVisit) {}

    public record Decision(boolean approve, String counselor) {}

    public record DecisionResult(String outcome, String status) {}

    public record WithdrawalResult(String outcome, String status) {}

    public record ApplicationView(
            String applicationNumber,
            String applicant,
            String animal,
            String status,
            String visitNumber,
            String visitResult,
            String declineReason,
            String stoppedVisitNumber,
            String counselor,
            String flowStatus) {}
}
