package example.exammarking;

import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;

/** Grading one sheet is its own job; its Flow ID is the grading number. */
public class GradeSheetFlow implements Flow<ExamSheet> {
    private final ScoreSheet scoreSheet;

    public GradeSheetFlow(final FakeScoringService scoring) {
        this.scoreSheet = new ScoreSheet(scoring);
    }

    @Override
    public StepList<ExamSheet> getSteps() {
        return StepList.startStep(scoreSheet);
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Ask the scoring service for the sheet's score and complete with it."
    static final class ScoreSheet implements Step<ExamSheet> {
        private final FakeScoringService scoring;

        ScoreSheet(final FakeScoringService scoring) {
            this.scoring = scoring;
        }

        @Override
        public Class<ExamSheet> getInputType() {
            return ExamSheet.class;
        }

        @Override
        public StepDecision execute(final Context context, final ExamSheet sheet) {
            final SheetGrade grade = scoring.scoreSheet(sheet, context.getFlowId());
            return StepDecision.gracefulComplete(grade);
        }
    }
}
