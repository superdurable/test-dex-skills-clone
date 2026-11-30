package org.examboard.marking;

import java.util.List;

/** Wire types shared by the marking Flows and the controller. */
public final class MarkingTypes {
    private MarkingTypes() {}

    public record AdmissionResult(String outcome) {
        public static final String ACCEPTED = "ACCEPTED";
        public static final String SESSION_FULL = "SESSION_FULL";
    }

    public record GradingBatch(List<SheetGradingFlow.GradingRequest> requests) {}

    public record GradingReport(String sessionFlowId, String gradingNumber, String outcome, Integer score) {
        public static final String GRADED = "GRADED";
        public static final String FAILED = "FAILED";
    }

    public record GradingNumbers(List<String> numbers) {}

    public record GradingResult(String gradingNumber, String outcome, Integer score) {}

    public record SessionCounts(long graded, long failed, long grading, long waiting) {}

    public record SessionSummary(long graded, long failed) {}

    public static String gradingNumber(String sessionNumber, String sheetId) {
        return "grading-" + sessionNumber + "-" + sheetId;
    }

    public static String sessionFlowId(String sessionNumber) {
        return "marking-session-" + sessionNumber;
    }
}
