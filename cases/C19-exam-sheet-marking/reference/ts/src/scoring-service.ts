/** Exam sheet types and a fake scoring service that returns fixed scores. */

export interface ExamSheet {
  readonly sheetId: string;
  readonly candidateNumber: string;
  readonly stationId: string;
}

export interface SheetGrade {
  readonly sheetId: string;
  readonly score: number;
}

export class FakeScoringService {
  /** Scores one sheet; the grading number makes a repeated call return the same grade. */
  public scoreSheet(sheet: ExamSheet, gradingNumber: string): SheetGrade {
    void gradingNumber;
    return { sheetId: sheet.sheetId, score: 42 };
  }
}
