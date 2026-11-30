import {
  Attribute, AttributeMap, Channel, ExecuteFailure, Join, StepList, StepMovement, Wait, booleanCodec,
  goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec,
  type Context, type Flow, type JoinRound, type PersistenceSchema,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  parseAdjustments,
  type Outcome, type Progress, type RoundReport, type SpreadsheetStage,
} from "./model.js";
import type { BudgetServices } from "./services.js";

type Services = () => BudgetServices;

export interface Adjustment {
  department: string;
  amount_usd: number;
}

interface RoundInput {
  adjustments: Adjustment[];
}

interface Branch {
  index: number;
  adjustment: Adjustment;
  round: JoinRound;
}

interface Applying extends Branch {
  appliedStartedAt: string;
  stage: SpreadsheetStage;
}

const spreadsheetToken = new Channel("spreadsheet-token", booleanCodec);
const finished = new Join("department-outcomes", jsonCodec<{ index: number; result: Outcome }>());
const minute = 60_000;
const roundInputCodec = jsonCodec<RoundInput>({
  typeName: "RoundInput",
  decode: (value) => ({
    adjustments: parseAdjustments((value as Partial<RoundInput> | null)?.adjustments),
  }),
});
export const roundReportCodec = jsonCodec<RoundReport>({ typeName: "RoundReport" });
export const roundInput = new Attribute("round-input", roundInputCodec);
export const roundReport = new Attribute("round-report", roundReportCodec);
export const departmentProgress = new AttributeMap("department-progress", jsonCodec<Progress>());

function serviceOptions(timeoutMs: number): StepOptions {
  return {
    executeDurability: "sync",
    executeMethodTimeoutMs: timeoutMs,
    heartbeatTimeoutMs: timeoutMs,
    executeRetry: { maximumAttempts: 2, totalDurationMs: 2 * timeoutMs + minute },
  };
}

function setProgress(context: Context, branch: Branch, outcome: "awaiting_spreadsheet" | SpreadsheetStage,
  appliedStartedAt: string | null = null): void {
  departmentProgress.set(context, String(branch.index), {
    ...branch.adjustment,
    outcome,
    appliedStartedAt,
    appliedFinishedAt: null,
  });
}

function recordOutcome(context: Context, branch: Branch, result: Outcome): void {
  departmentProgress.set(context, String(branch.index), result);
}

function failureDetail(context: Context): string {
  return context.recoveryError?.detail || "Step exhausted its attempts.";
}

// dex:group group-id:approval group-label:"Department approval"
// dex:explanation text:"Start a separate approval check for each department."
class StartRound implements Step<RoundInput> {
  readonly inputCodec = roundInputCodec;
  getStepType() { return "StartRound"; }

  execute(context: Context, input: RoundInput): StepDecision {
    if (!roundInput.get(context)) roundInput.set(context, input);
    spreadsheetToken.publish(context, true);
    return goToMany(...finished.fork(
      context,
      input.adjustments.map((adjustment, index) => (round) =>
        StepMovement.of(CheckApproval, { index, adjustment, round })),
      (round) => StepMovement.of(CompileReport, round),
    ));
  }
}

// dex:group group-id:approval group-label:"Department approval"
// dex:explanation text:"Check one adjustment and let it seek spreadsheet access as soon as it passes."
class CheckApproval implements Step<Branch> {
  constructor(private readonly services: Services) {}
  getStepType() { return "CheckApproval"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions(245 * minute),
      executeFailure: ExecuteFailure.proceedTo(RecordApprovalFailure),
    };
  }

  async execute(context: Context, branch: Branch): Promise<StepDecision> {
    const services = this.services;
    await services().approve(branch.adjustment, context.cancellationSignal);
    setProgress(context, branch, "awaiting_spreadsheet");
    return goTo(AcquireSpreadsheet, branch);
  }
}

// dex:group group-id:approval group-label:"Department approval"
// dex:explanation text:"Record an approval failure before any spreadsheet work begins."
class RecordApprovalFailure implements Step<Branch> {
  getStepType() { return "RecordApprovalFailure"; }

  execute(context: Context, branch: Branch): StepDecision {
    const result: Outcome = {
      ...branch.adjustment,
      outcome: "failed",
      failedStage: "approval",
      error: failureDetail(context),
      appliedStartedAt: null,
      appliedFinishedAt: null,
    };
    recordOutcome(context, branch, result);
    return finished.endBranch(context, branch.round, { index: branch.index, result });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Take exclusive access to the regional sheet and record when application starts."
class AcquireSpreadsheet implements Step<Branch> {
  getStepType() { return "AcquireSpreadsheet"; }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RecordAdmissionFailure) };
  }

  waitFor(): Wait {
    return Wait.until(spreadsheetToken.forOne());
  }

  execute(context: Context, branch: Branch): StepDecision {
    const appliedStartedAt = new Date().toISOString();
    setProgress(context, branch, "open_draft", appliedStartedAt);
    return goTo(OpenDraft, { ...branch, stage: "open_draft", appliedStartedAt });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Return the token if the spreadsheet handoff fails."
class RecordAdmissionFailure implements Step<Branch> {
  getStepType() { return "RecordAdmissionFailure"; }

  execute(context: Context, branch: Branch): StepDecision {
    const result: Outcome = {
      ...branch.adjustment,
      outcome: "failed",
      failedStage: "admission",
      error: failureDetail(context),
      appliedStartedAt: null,
      appliedFinishedAt: null,
    };
    recordOutcome(context, branch, result);
    spreadsheetToken.publish(context, true);
    return finished.endBranch(context, branch.round, { index: branch.index, result });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Open a revision draft from the last saved sheet."
class OpenDraft implements Step<Applying> {
  constructor(private readonly services: Services) {}
  getStepType() { return "OpenDraft"; }

  getStepOptions(): StepOptions {
    return { ...serviceOptions(minute), executeFailure: ExecuteFailure.proceedTo(RecordSpreadsheetFailure) };
  }

  async execute(context: Context, branch: Applying): Promise<StepDecision> {
    const services = this.services;
    await services().openDraft(branch.adjustment, context.cancellationSignal);
    setProgress(context, branch, "compute_figures", branch.appliedStartedAt);
    return goTo(ComputeFigures, { ...branch, stage: "compute_figures" });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Compute the figures or withdraw the adjustment and release the sheet if it is obsolete."
class ComputeFigures implements Step<Applying> {
  constructor(private readonly services: Services) {}
  getStepType() { return "ComputeFigures"; }

  getStepOptions(): StepOptions {
    return { ...serviceOptions(6 * minute), executeFailure: ExecuteFailure.proceedTo(RecordSpreadsheetFailure) };
  }

  async execute(context: Context, branch: Applying): Promise<StepDecision> {
    const services = this.services;
    const outcome = await services().compute(branch.adjustment.department, context.cancellationSignal);
    if (outcome === "obsolete") {
      const result: Outcome = {
        ...branch.adjustment,
        outcome: "withdrawn",
        appliedStartedAt: branch.appliedStartedAt,
        appliedFinishedAt: new Date().toISOString(),
      };
      recordOutcome(context, branch, result);
      spreadsheetToken.publish(context, true);
      return finished.endBranch(context, branch.round, { index: branch.index, result });
    }
    setProgress(context, branch, "save_sheet", branch.appliedStartedAt);
    return goTo(SaveSheet, { ...branch, stage: "save_sheet" });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Save the computed draft, record the saved version, and release the sheet."
class SaveSheet implements Step<Applying> {
  constructor(private readonly services: Services) {}
  getStepType() { return "SaveSheet"; }

  getStepOptions(): StepOptions {
    return { ...serviceOptions(minute), executeFailure: ExecuteFailure.proceedTo(RecordSpreadsheetFailure) };
  }

  async execute(context: Context, branch: Applying): Promise<StepDecision> {
    const services = this.services;
    const sheetVersion = await services().save(branch.adjustment.department, context.cancellationSignal);
    const result: Outcome = {
      ...branch.adjustment,
      outcome: "saved",
      sheetVersion,
      appliedStartedAt: branch.appliedStartedAt,
      appliedFinishedAt: new Date().toISOString(),
    };
    recordOutcome(context, branch, result);
    spreadsheetToken.publish(context, true);
    return finished.endBranch(context, branch.round, { index: branch.index, result });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Record an exhausted spreadsheet stage and release the sheet for the next adjustment."
class RecordSpreadsheetFailure implements Step<Applying> {
  getStepType() { return "RecordSpreadsheetFailure"; }

  execute(context: Context, branch: Applying): StepDecision {
    const result: Outcome = {
      ...branch.adjustment,
      outcome: "failed",
      failedStage: branch.stage,
      error: failureDetail(context),
      appliedStartedAt: branch.appliedStartedAt,
      appliedFinishedAt: new Date().toISOString(),
    };
    recordOutcome(context, branch, result);
    spreadsheetToken.publish(context, true);
    return finished.endBranch(context, branch.round, { index: branch.index, result });
  }
}

// dex:group group-id:report group-label:"Finance report"
// dex:explanation text:"Wait for every department outcome and persist the round report."
class CompileReport implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return "CompileReport"; }

  waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(finished.forAllBranches(round));
  }

  execute(context: Context, round: JoinRound): StepDecision {
    const departments = [...finished.branchResults(context, round)]
      .sort((left, right) => left.index - right.index)
      .map(({ result }) => result);
    const report: RoundReport = {
      roundStartedAt: context.flowStartedAt.toISOString(),
      roundFinishedAt: new Date().toISOString(),
      departments,
    };
    roundReport.set(context, report);
    return gracefulComplete(report);
  }
}

export class RegionalBudgetRevision implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval: CheckApproval;
  private readonly recordApprovalFailure = new RecordApprovalFailure();
  private readonly acquireSpreadsheet = new AcquireSpreadsheet();
  private readonly recordAdmissionFailure = new RecordAdmissionFailure();
  private readonly openDraft: OpenDraft;
  private readonly computeFigures: ComputeFigures;
  private readonly saveSheet: SaveSheet;
  private readonly recordSpreadsheetFailure = new RecordSpreadsheetFailure();
  private readonly compileReport = new CompileReport();

  constructor(services: Services) {
    this.checkApproval = new CheckApproval(services);
    this.openDraft = new OpenDraft(services);
    this.computeFigures = new ComputeFigures(services);
    this.saveSheet = new SaveSheet(services);
  }

  getFlowType() { return "RegionalBudgetRevision"; }
  getSteps() {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval,
      this.recordApprovalFailure,
      this.acquireSpreadsheet,
      this.recordAdmissionFailure,
      this.openDraft,
      this.computeFigures,
      this.saveSheet,
      this.recordSpreadsheetFailure,
      this.compileReport,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundInput, roundReport, departmentProgress], channels: [spreadsheetToken, finished] };
  }
}
