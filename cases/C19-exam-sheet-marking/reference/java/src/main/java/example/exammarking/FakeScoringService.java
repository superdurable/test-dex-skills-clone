package example.exammarking;

/** A fake scoring service that returns fixed scores. */
public class FakeScoringService {
    /** Scores one sheet; the grading number makes a repeated call return the same grade. */
    public SheetGrade scoreSheet(final ExamSheet sheet, final String gradingNumber) {
        return new SheetGrade(sheet.sheetId, 42);
    }
}
