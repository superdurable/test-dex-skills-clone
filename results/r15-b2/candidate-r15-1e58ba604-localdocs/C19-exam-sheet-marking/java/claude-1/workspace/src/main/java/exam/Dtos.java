package exam;

import java.util.List;

/** Wire types shared by the flows and the controller. */
public final class Dtos {
    private Dtos() {}

    public record Sheet(String sheetId, String candidateNumber) {}

    public record SessionStart(String sessionNumber, List<Sheet> sheets) {}

    /** Per-sheet bookkeeping in the session; status is WAITING, GRADING, GRADED or FAILED. */
    public record SheetRecord(String sheetId, String candidateNumber, String status, String gradingNumber, Double score) {}

    /** What a worker slot hands from "take next sheet" to "await its grading". */
    public record GradingTask(int slot, String sheetId, String candidateNumber, String gradingNumber) {}

    public record GradingRequest(String sessionNumber, String sheetId, String candidateNumber) {}

    public record SubmitResult(String outcome) {}

    public record SessionStatus(String sessionNumber, String state, int graded, int failed, int grading, int waiting, int total) {}

    public record GradingInfo(String gradingNumber, String status, String sessionNumber, String sheetId, String candidateNumber, Double score) {}
}
