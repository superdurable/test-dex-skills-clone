package example.exammarking;

/** The score of one graded sheet. */
public final class SheetGrade {
    public String sheetId;
    public int score;

    public SheetGrade() {}

    public SheetGrade(final String sheetId, final int score) {
        this.sheetId = sheetId;
        this.score = score;
    }
}
