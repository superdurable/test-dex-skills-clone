package exam;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Plain data types shared by the flows and the controller. */
public final class Models {
    private Models() {}

    public record Sheet(String sheetId, String candidateNumber) {}

    /** Start input of a marking session: its number and the first batch of sheets. */
    public record SheetBatch(List<Sheet> sheets) {}

    public record SessionStart(String sessionNumber, List<Sheet> sheets) {}

    /** Input of one grading job. The grading number is the Flow ID of the grading flow. */
    public record GradingInput(String gradingNumber, String sessionNumber, String sheetId, String candidateNumber) {}

    public record Tracked(Sheet sheet, String gradingNumber, String runId) {}

    public record Outcome(Sheet sheet, boolean graded) {}

    public record SheetResult(String sheetId, String result, String gradingNumber) {}

    /** result per sheet: ACCEPTED, ALREADY_ACCEPTED, FULL (send again later). */
    public record SubmitResult(boolean ended, List<SheetResult> results) {}

    public record SessionSummary(String sessionNumber, String status, int graded, int grading, int waiting, int failed) {}

    /** The whole session book-keeping, one Attribute guarded by one lock. */
    public static class SessionState {
        public String sessionNumber;
        public String status = "OPEN"; // OPEN or ENDED
        public int active;
        public int graded;
        public int failed;
        public List<Sheet> waiting = new ArrayList<>();
        public Set<String> known = new HashSet<>();

        public SessionState() {}
    }
}
