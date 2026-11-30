package example.exammarking;

import java.util.List;

/** Start input of a marking session: its number and the first batch of sheets. */
public final class MarkingSessionStart {
    public String sessionNumber;
    public List<ExamSheet> firstBatch;

    public MarkingSessionStart() {}

    public MarkingSessionStart(final String sessionNumber, final List<ExamSheet> firstBatch) {
        this.sessionNumber = sessionNumber;
        this.firstBatch = firstBatch;
    }
}
