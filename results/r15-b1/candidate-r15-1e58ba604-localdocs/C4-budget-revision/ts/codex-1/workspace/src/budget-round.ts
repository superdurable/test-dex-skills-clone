import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Wait,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, rpc,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { BudgetServices, stageTimeoutMs, type Adjustment, type Stage } from "./services.js";

export interface RoundInput {
  quarter: string;
  adjustments: { department: string; amount_usd: number }[];
}

export type Outcome = "saved" | "failed" | "withdrawn";
type SpreadsheetStage = Exclude<Stage, "approval">;

interface DepartmentState extends Adjustment {
  outcome: Outcome | null;
  stage: Stage | null;
  applicationStartedAt: string | null;
  applicationFinishedAt: string | null;
  reason?: string;
  sheetVersion?: number;
}

export interface RoundState {
  quarter: string;
  status: "running" | "completed";
  departments: DepartmentState[];
}

export function parseRound(value: unknown): RoundInput {
  if (!value || typeof value !== "object") throw new TypeError("Expected a round object");
  const input = value as Partial<RoundInput>;
  if (typeof input.quarter !== "string" || !/^\d{4}-Q[1-4]$/.test(input.quarter)) {
    throw new TypeError("Quarter must be YYYY-Q1, YYYY-Q2, YYYY-Q3, or YYYY-Q4");
  }
  // The Dex run has one consumer in addition to the approval Steps.
  if (!Array.isArray(input.adjustments) || input.adjustments.length > 999) {
    throw new TypeError("Expected an array of at most 999 adjustments");
  }
  const departments = new Set<string>();
  const adjustments = input.adjustments.map((adjustment) => {
    if (!adjustment || typeof adjustment.department !== "string" ||
        !adjustment.department.trim() || !Number.isFinite(adjustment.amount_usd)) {
      throw new TypeError("Each adjustment needs a department and a finite amount_usd");
    }
    const department = adjustment.department.trim();
    if (departments.has(department)) throw new TypeError(`Duplicate department: ${department}`);
    departments.add(department);
    return { department, amount_usd: adjustment.amount_usd };
  });
  return { quarter: input.quarter, adjustments };
}

interface DepartmentWork {
  index: number;
  adjustment: Adjustment;
}

type ApprovalResult = { work: DepartmentWork; failure?: string };
type ApplicationResult = {
  work: DepartmentWork;
  outcome: Outcome;
  finishedAt: string | null;
  reason?: string;
  sheetVersion?: number;
};

const roundInputCodec = jsonCodec<RoundInput>({ typeName: "RoundInput", decode: parseRound });
const roundStateCodec = jsonCodec<RoundState>({ typeName: "RoundState" });
const workCodec = jsonCodec<DepartmentWork>();
const state = new Attribute("round-state", roundStateCodec);
const approvals = new Channel("approval-results", jsonCodec<ApprovalResult>());

function readState(context: Context): RoundState {
  const round = state.get(context);
  if (!round) throw new Error("Round state is missing");
  return round;
}

function beginStage(context: Context, index: number, stage: SpreadsheetStage): void {
  const round = readState(context);
  const department = round.departments[index];
  department.stage = stage;
  department.applicationStartedAt ??= new Date().toISOString();
  state.set(context, round);
}

function stageOptions(stage: Stage): StepOptions {
  // Leave time to dispatch the request and commit after a full-length provider call.
  const timeoutMs = stageTimeoutMs[stage] + 30_000;
  return {
    executeMethodTimeoutMs: timeoutMs,
    heartbeatTimeoutMs: timeoutMs,
    executeRetry: { maximumAttempts: 2, totalDurationMs: 2 * timeoutMs + 60_000 },
    executeDurability: "sync",
  };
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Start one approval per department and one consumer for the shared sheet."
class StartRound implements Step<RoundInput> {
  readonly inputCodec = roundInputCodec;

  getStepType(): string { return "StartRound"; }

  execute(context: Context, input: RoundInput): StepDecision {
    const round: RoundState = {
      quarter: input.quarter,
      status: input.adjustments.length === 0 ? "completed" : "running",
      departments: input.adjustments.map((adjustment) => ({
        ...adjustment,
        outcome: null,
        stage: "approval",
        applicationStartedAt: null,
        applicationFinishedAt: null,
      })),
    };
    state.set(context, round);
    if (round.status === "completed") return gracefulComplete(round);
    return goToMany(
      ...input.adjustments.map((adjustment, index) => StepMovement.of(CheckApproval, { index, adjustment })),
      StepMovement.of(TakeApprovalResult, undefined),
    );
  }
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Call the approval service and publish the completed decision."
class CheckApproval implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "CheckApproval"; }
  getStepOptions(): StepOptions {
    return {
      ...stageOptions("approval"),
      executeFailure: ExecuteFailure.proceedTo(ApprovalFailed),
    };
  }

  async execute(context: AsyncContext, work: DepartmentWork): Promise<StepDecision> {
    const passed = await this.services.approve(context, work.adjustment);
    approvals.publish(context, passed ? { work } : { work, failure: "Approval did not pass" });
    return deadEnd();
  }
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Publish a failed approval outcome when its retry budget runs out."
class ApprovalFailed implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  getStepType(): string { return "ApprovalFailed"; }

  execute(context: Context, work: DepartmentWork): StepDecision {
    approvals.publish(context, { work, failure: context.recoveryError?.detail || "Approval attempts exhausted" });
    return deadEnd();
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Take the next decision and start applying an approved adjustment when the sheet is free."
class TakeApprovalResult implements Step<void> {
  getStepType(): string { return "TakeApprovalResult"; }

  waitFor(): Wait { return Wait.until(approvals.forOne()); }

  execute(context: Context): StepDecision {
    const [result] = approvals.results(context);
    if (result.failure !== undefined) {
      return goTo(RecordOutcome, {
        work: result.work, outcome: "failed", finishedAt: null, reason: result.failure,
      });
    }
    beginStage(context, result.work.index, "open");
    return goTo(OpenDraft, result.work);
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Open a revision draft based on the latest saved sheet."
class OpenDraft implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "OpenDraft"; }
  getStepOptions(): StepOptions {
    return {
      ...stageOptions("open"),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: AsyncContext, work: DepartmentWork): Promise<StepDecision> {
    await this.services.open(context, work.adjustment);
    beginStage(context, work.index, "compute");
    return goTo(ComputeFigures, work);
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Compute the draft figures or withdraw an obsolete adjustment."
class ComputeFigures implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "ComputeFigures"; }
  getStepOptions(): StepOptions {
    return {
      ...stageOptions("compute"),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: AsyncContext, work: DepartmentWork): Promise<StepDecision> {
    const result = await this.services.compute(context, work.adjustment.department);
    if (result.value === "obsolete") {
      return goTo(RecordOutcome, {
        work, outcome: "withdrawn", finishedAt: result.answeredAt, reason: "Adjustment is obsolete",
      });
    }
    beginStage(context, work.index, "save");
    return goTo(SaveSheet, work);
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Save the computed draft as the new shared budget version."
class SaveSheet implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "SaveSheet"; }
  getStepOptions(): StepOptions {
    return {
      ...stageOptions("save"),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: AsyncContext, work: DepartmentWork): Promise<StepDecision> {
    const result = await this.services.save(context, work.adjustment.department);
    return goTo(RecordOutcome, {
      work, outcome: "saved", finishedAt: result.answeredAt, sheetVersion: result.value.sheetVersion,
    });
  }
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Release the spreadsheet path after a stage runs out of attempts."
class ApplicationFailed implements Step<DepartmentWork> {
  readonly inputCodec = workCodec;
  getStepType(): string { return "ApplicationFailed"; }

  execute(context: Context, work: DepartmentWork): StepDecision {
    return goTo(RecordOutcome, {
      work,
      outcome: "failed",
      finishedAt: new Date().toISOString(),
      reason: context.recoveryError?.detail || "Spreadsheet stage attempts exhausted",
    });
  }
}

// dex:group group-id:report group-label:"Round report"
// dex:explanation text:"Record a department's terminal outcome and close the round after the last result."
class RecordOutcome implements Step<ApplicationResult> {
  readonly inputCodec = jsonCodec<ApplicationResult>();
  getStepType(): string { return "RecordOutcome"; }

  execute(context: Context, result: ApplicationResult): StepDecision {
    const round = readState(context);
    const department = round.departments[result.work.index];
    department.outcome = result.outcome;
    department.applicationFinishedAt = result.finishedAt;
    if (result.reason !== undefined) department.reason = result.reason;
    if (result.sheetVersion !== undefined) department.sheetVersion = result.sheetVersion;
    if (result.outcome !== "failed") department.stage = null;
    if (round.departments.every((entry) => entry.outcome !== null)) {
      round.status = "completed";
      state.set(context, round);
      return gracefulComplete(round);
    }
    state.set(context, round);
    return goTo(TakeApprovalResult, undefined);
  }
}

export class RegionalBudgetRound implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval: CheckApproval;
  private readonly approvalFailed = new ApprovalFailed();
  private readonly takeApprovalResult = new TakeApprovalResult();
  private readonly openDraft: OpenDraft;
  private readonly computeFigures: ComputeFigures;
  private readonly saveSheet: SaveSheet;
  private readonly applicationFailed = new ApplicationFailed();
  private readonly recordOutcome = new RecordOutcome();

  constructor(services: BudgetServices) {
    this.checkApproval = new CheckApproval(services);
    this.openDraft = new OpenDraft(services);
    this.computeFigures = new ComputeFigures(services);
    this.saveSheet = new SaveSheet(services);
  }

  getFlowType(): string { return "RegionalBudgetRound"; }

  getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval, this.approvalFailed, this.takeApprovalResult, this.openDraft,
      this.computeFigures, this.saveSheet, this.applicationFailed, this.recordOutcome,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [state], channels: [approvals] };
  }

  @rpc({ outputCodec: jsonCodec<RoundState | null>() })
  readRound(context: Context): RPCResult<RoundState | null> {
    return { output: state.get(context) ?? null };
  }
}
