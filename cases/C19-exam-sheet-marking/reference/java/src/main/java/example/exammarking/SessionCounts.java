package example.exammarking;

/** How many sheets of a session are graded, being graded, and waiting. */
public final class SessionCounts {
    public int graded;
    public int gradingFailed;
    public int inGrading;
    public int waiting;

    public SessionCounts() {}

    public SessionCounts(final int graded, final int gradingFailed, final int inGrading, final int waiting) {
        this.graded = graded;
        this.gradingFailed = gradingFailed;
        this.inGrading = inGrading;
        this.waiting = waiting;
    }
}
