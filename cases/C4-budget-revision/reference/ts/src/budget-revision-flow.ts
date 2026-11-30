/** BudgetRevisionFlow: check every adjustment at once, then apply them one at a time. */

import {
  Channel,
  ExecuteFailure,
  StepList,
  StepMovement,
  Wait,
  deadEnd,
  doubleCodec,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { BudgetAdjustment, FakeApprovalService, FakeSpreadsheetService } from "./spreadsheet-service.js";

export interface RevisionRound {
  readonly roundId: string;
  readonly adjustments: readonly BudgetAdjustment[];
}

export interface AdjustmentTurn {
  readonly adjustment: BudgetAdjustment;
  readonly startedAtMillis?: number;
}

export type AdjustmentOutcome = "saved" | "withdrawn" | "failed";

export interface AdjustmentRecord {
  readonly department: string;
  readonly outcome: AdjustmentOutcome;
  readonly startedAtMillis: number;
  readonly finishedAtMillis: number;
}

export interface RevisionReport {
  readonly adjustments: readonly AdjustmentRecord[];
}

// One message in this Channel is the turn: only its holder may open, compute, and save.
export const budgetToken = new Channel("budgetToken", stringCodec);
export const adjustmentFinished = new Channel(
  "adjustmentFinished",
  jsonCodec<AdjustmentRecord>({ typeName: "AdjustmentRecord" }),
);

const STAGE_RETRY = { initialIntervalMs: 1_000, maximumAttempts: 2 };

function sectionStepOptions(): StepOptions {
  return {
    executeRetry: STAGE_RETRY,
    executeFailure: ExecuteFailure.proceedTo(ReleaseBudgetToken),
  };
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Publish the single turn and start one check per department plus the report."
class StartRevisionRound implements Step<RevisionRound> {
  public getStepType(): string {
    return "StartRevisionRound";
  }

  public execute(context: Context, round: RevisionRound): StepDecision {
    budgetToken.publish(context, "budget");
    return goToMany(
      ...round.adjustments.map((adjustment) => StepMovement.of(CheckAdjustment, adjustment)),
      StepMovement.of(FinishRevisionRound, round.adjustments.length),
    );
  }
}

// dex:group group-id:check group-label:"Check"
// dex:explanation text:"Have the department's approval service check its adjustment."
class CheckAdjustment implements Step<BudgetAdjustment> {
  public constructor(private readonly approvals: FakeApprovalService) {}

  public getStepType(): string {
    return "CheckAdjustment";
  }

  public getStepOptions(): StepOptions {
    return {
      executeRetry: STAGE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(RecordFailedCheck),
    };
  }

  public execute(_context: Context, adjustment: BudgetAdjustment): StepDecision {
    this.approvals.checkAdjustment(adjustment);
    return goTo(EnterBudgetRevision, { adjustment });
  }
}

// dex:group group-id:check group-label:"Check"
// dex:explanation text:"Record an adjustment whose check failed; it never held the turn."
class RecordFailedCheck implements Step<BudgetAdjustment> {
  public getStepType(): string {
    return "RecordFailedCheck";
  }

  public execute(context: Context, adjustment: BudgetAdjustment): StepDecision {
    const now = Date.now();
    adjustmentFinished.publish(context, {
      department: adjustment.department,
      outcome: "failed",
      startedAtMillis: now,
      finishedAtMillis: now,
    });
    return deadEnd();
  }
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Wait for the turn; this handoff does no protected work."
class EnterBudgetRevision implements Step<AdjustmentTurn> {
  public getStepType(): string {
    return "EnterBudgetRevision";
  }

  public getStepOptions(): StepOptions {
    return sectionStepOptions();
  }

  public waitFor(_context: Context, _turn: AdjustmentTurn): Wait {
    return Wait.until(budgetToken.forOne());
  }

  public execute(_context: Context, turn: AdjustmentTurn): StepDecision {
    return goTo(OpenRevisionDraft, turn);
  }
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenRevisionDraft implements Step<AdjustmentTurn> {
  public constructor(private readonly sheets: FakeSpreadsheetService) {}

  public getStepType(): string {
    return "OpenRevisionDraft";
  }

  public getStepOptions(): StepOptions {
    return sectionStepOptions();
  }

  public execute(_context: Context, turn: AdjustmentTurn): StepDecision {
    const startedAtMillis = turn.startedAtMillis ?? Date.now();
    this.sheets.openRevisionDraft(turn.adjustment);
    return goTo(ComputeRevisedFigures, { ...turn, startedAtMillis });
  }
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Compute the revised figures, or withdraw an obsolete adjustment and hand the turn on."
class ComputeRevisedFigures implements Step<AdjustmentTurn> {
  public constructor(private readonly sheets: FakeSpreadsheetService) {}

  public getStepType(): string {
    return "ComputeRevisedFigures";
  }

  public getStepOptions(): StepOptions {
    return sectionStepOptions();
  }

  public execute(context: Context, turn: AdjustmentTurn): StepDecision {
    const result = this.sheets.computeRevisedFigures(turn.adjustment);
    if (result.obsolete) {
      leaveBudgetRevision(context, turn, "withdrawn");
      return deadEnd();
    }
    return goTo(SaveRevisedSheet, turn);
  }
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Save the revised sheet and hand the turn on."
class SaveRevisedSheet implements Step<AdjustmentTurn> {
  public constructor(private readonly sheets: FakeSpreadsheetService) {}

  public getStepType(): string {
    return "SaveRevisedSheet";
  }

  public getStepOptions(): StepOptions {
    return sectionStepOptions();
  }

  public execute(context: Context, turn: AdjustmentTurn): StepDecision {
    this.sheets.saveRevisedSheet(turn.adjustment);
    leaveBudgetRevision(context, turn, "saved");
    return deadEnd();
  }
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Record a failed adjustment and hand the turn on."
class ReleaseBudgetToken implements Step<AdjustmentTurn> {
  public getStepType(): string {
    return "ReleaseBudgetToken";
  }

  public execute(context: Context, turn: AdjustmentTurn): StepDecision {
    leaveBudgetRevision(context, turn, "failed");
    return deadEnd();
  }
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Wait for every adjustment's outcome and finish the round with the report."
class FinishRevisionRound implements Step<number> {
  public readonly inputCodec = doubleCodec;

  public getStepType(): string {
    return "FinishRevisionRound";
  }

  public waitFor(_context: Context, adjustmentCount: number): Wait {
    return Wait.until(adjustmentFinished.forN(adjustmentCount));
  }

  public execute(context: Context, _adjustmentCount: number): StepDecision {
    const report: RevisionReport = { adjustments: adjustmentFinished.results(context) };
    return gracefulComplete(report);
  }
}

/** Records the outcome and publishes the turn back, in the same Execute. */
function leaveBudgetRevision(context: Context, turn: AdjustmentTurn, outcome: AdjustmentOutcome): void {
  const finishedAtMillis = Date.now();
  adjustmentFinished.publish(context, {
    department: turn.adjustment.department,
    outcome,
    startedAtMillis: turn.startedAtMillis ?? finishedAtMillis,
    finishedAtMillis,
  });
  budgetToken.publish(context, "budget");
}

export class BudgetRevisionFlow implements Flow<RevisionRound> {
  private readonly startRevisionRound = new StartRevisionRound();
  private readonly checkAdjustment: CheckAdjustment;
  private readonly recordFailedCheck = new RecordFailedCheck();
  private readonly enterBudgetRevision = new EnterBudgetRevision();
  private readonly openRevisionDraft: OpenRevisionDraft;
  private readonly computeRevisedFigures: ComputeRevisedFigures;
  private readonly saveRevisedSheet: SaveRevisedSheet;
  private readonly releaseBudgetToken = new ReleaseBudgetToken();
  private readonly finishRevisionRound = new FinishRevisionRound();

  public constructor(approvals: FakeApprovalService, sheets: FakeSpreadsheetService) {
    this.checkAdjustment = new CheckAdjustment(approvals);
    this.openRevisionDraft = new OpenRevisionDraft(sheets);
    this.computeRevisedFigures = new ComputeRevisedFigures(sheets);
    this.saveRevisedSheet = new SaveRevisedSheet(sheets);
  }

  public getFlowType(): string {
    return "BudgetRevisionFlow";
  }

  public getSteps(): StepList<RevisionRound> {
    return StepList.startStep(this.startRevisionRound).otherSteps(
      this.checkAdjustment,
      this.recordFailedCheck,
      this.enterBudgetRevision,
      this.openRevisionDraft,
      this.computeRevisedFigures,
      this.saveRevisedSheet,
      this.releaseBudgetToken,
      this.finishRevisionRound,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { channels: [budgetToken, adjustmentFinished] };
  }
}
