/** GradeSheetFlow: grading one sheet is its own job; its Flow ID is the grading number. */

import {
  StepList,
  gracefulComplete,
  jsonCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import type { ExamSheet, FakeScoringService, SheetGrade } from "./scoring-service.js";

export const examSheetCodec = jsonCodec<ExamSheet>({ typeName: "ExamSheet" });
export const sheetGradeCodec = jsonCodec<SheetGrade>({ typeName: "SheetGrade" });

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Ask the scoring service for the sheet's score and complete with it."
class ScoreSheet implements Step<ExamSheet> {
  public readonly inputCodec = examSheetCodec;

  public constructor(private readonly scoring: FakeScoringService) {}

  public getStepType(): string {
    return "ScoreSheet";
  }

  public execute(context: Context, sheet: ExamSheet): StepDecision {
    const grade = this.scoring.scoreSheet(sheet, context.flowId);
    return gracefulComplete(grade);
  }
}

export class GradeSheetFlow implements Flow<ExamSheet> {
  private readonly scoreSheet: ScoreSheet;

  public constructor(scoring: FakeScoringService) {
    this.scoreSheet = new ScoreSheet(scoring);
  }

  public getFlowType(): string {
    return "GradeSheetFlow";
  }

  public getSteps() {
    return StepList.startStep(this.scoreSheet);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {};
  }
}
