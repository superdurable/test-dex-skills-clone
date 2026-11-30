package example.exammarking;

/** One scanned answer sheet sent by a scanning station. */
public final class ExamSheet {
    public String sheetId;
    public String candidateNumber;
    public String stationId;

    public ExamSheet() {}

    public ExamSheet(final String sheetId, final String candidateNumber, final String stationId) {
        this.sheetId = sheetId;
        this.candidateNumber = candidateNumber;
        this.stationId = stationId;
    }
}
