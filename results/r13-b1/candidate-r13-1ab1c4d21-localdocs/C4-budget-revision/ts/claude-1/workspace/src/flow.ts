import {
  Attribute,
  AttributeMap,
  Channel,
  ExecuteFailure,
  StepList,
  StepMovement,
  StepRef,
  Wait,
  booleanCodec,
  declareRPCMethod,
  deadEnd,
  gracefulComplete,
  goTo,
  goToMany,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { postJson, postOk } from "./services.js";

// ---------------------------------------------------------------- data

export interface Adjustment {
  readonly department: string;
  readonly amountUsd: number;
}
export interface RoundInput {
  readonly adjustments: readonly Adjustment[];
}
/** An adjustment that holds the sheet; `startedAt` is when its application began. */
export interface ApplyInput extends Adjustment {
  readonly startedAt: string;
}
export type OutcomeKind = "saved" | "failed" | "withdrawn";
export interface Outcome {
  readonly department: string;
  readonly amountUsd: number;
  readonly outcome: OutcomeKind;
  readonly detail: string;
  /** When applying began (sheet turn acquired); null when it never began. */
  readonly startedAt: string | null;
  /** When applying ended (saved, failed or withdrawn); null when it never began. */
  readonly finishedAt: string | null;
  readonly sheetVersion?: number;
}
export interface Report {
  readonly rows: readonly Outcome[];
  readonly text: string;
}
export interface RoundStatus {
  readonly finished: boolean;
  readonly departments: readonly { department: string; amountUsd: number; stage: string; outcome?: Outcome }[];
}

function validAdjustment(value: unknown): Adjustment {
  const c = value as Partial<Adjustment>;
  if (typeof c?.department !== "string" || c.department === "" || typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd)) {
    throw new TypeError("invalid adjustment");
  }
  return { department: c.department, amountUsd: c.amountUsd };
}
const adjustmentCodec = jsonCodec<Adjustment>({ typeName: "Adjustment", decode: validAdjustment });
const applyCodec = jsonCodec<ApplyInput>({
  typeName: "ApplyInput",
  decode: (v) => ({ ...validAdjustment(v), startedAt: String((v as ApplyInput).startedAt) }),
});
const roundCodec = jsonCodec<RoundInput>({
  typeName: "RoundInput",
  decode: (v) => {
    const list = (v as Partial<RoundInput>)?.adjustments;
    if (!Array.isArray(list)) {
      throw new TypeError("adjustments must be a list");
    }
    return { adjustments: list.map(validAdjustment) };
  },
});
const outcomeCodec = jsonCodec<Outcome>();
const reportCodec = jsonCodec<Report>();
const adjustmentListCodec = jsonCodec<Adjustment[]>();
const statusCodec = jsonCodec<RoundStatus>();

// ---------------------------------------------------------------- state

/** The adjustments of the round, set at start. */
export const roundAdjustments = new Attribute("round-adjustments", adjustmentListCodec);
export const roundFinished = new Attribute("round-finished", booleanCodec);
/** The finance report as readable text, set when the round ends. */
export const reportText = new Attribute("report-text", stringCodec);
export const reportData = new Attribute("report-data", reportCodec);
/** Per department: the final outcome (written once). */
export const outcomes = new AttributeMap("outcomes", outcomeCodec);
/** Per department: the current stage, for state reads. */
export const stages = new AttributeMap("stages", stringCodec);
/** One message per concluded adjustment; the report waits for as many as there are adjustments. */
export const concluded = new Channel("concluded", stringCodec);
/** Holds exactly one token: whoever consumes it may be between opening a draft and saving it. */
export const sheetTurn = new Channel("sheet-turn", stringCodec);

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** Two attempts at a stage, then the adjustment is recorded as failed. */
const TWO_ATTEMPTS = { maximumAttempts: 2, totalDurationMs: 24 * HOUR };

function conclude(context: Context, outcome: Outcome): void {
  outcomes.set(context, outcome.department, outcome);
  stages.set(context, outcome.department, outcome.outcome);
  concluded.publish(context, outcome.department);
}

// ---------------------------------------------------------------- report

function formatReport(rows: readonly Outcome[]): string {
  const lines = ["Budget revision round report", ""];
  for (const r of rows) {
    lines.push(
      `${r.department} | ${r.amountUsd} USD | ${r.outcome.toUpperCase()} | started ${r.startedAt ?? "-"} | finished ${r.finishedAt ?? "-"}` +
        `${r.sheetVersion !== undefined ? ` | sheet v${r.sheetVersion}` : ""} | ${r.detail}`,
    );
  }
  const count = (k: OutcomeKind) => rows.filter((r) => r.outcome === k).length;
  lines.push("", `Saved: ${count("saved")}, failed: ${count("failed")}, withdrawn: ${count("withdrawn")}`);
  return lines.join("\n");
}

function writeReport(context: Context, rows: readonly Outcome[]): Report {
  const report: Report = { rows, text: formatReport(rows) };
  reportData.set(context, report);
  reportText.set(context, report.text);
  roundFinished.set(context, true);
  return report;
}

// ---------------------------------------------------------------- steps

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Opens the sheet turn and starts every department's approval check at once."
class StartRound implements Step<RoundInput> {
  public readonly inputCodec = roundCodec;
  public getStepType(): string {
    return "StartRound";
  }
  public execute(context: Context, input: RoundInput): StepDecision {
    if (input.adjustments.length === 0) {
      return gracefulComplete(writeReport(context, []));
    }
    sheetTurn.publish(context, "token");
    for (const a of input.adjustments) {
      stages.set(context, a.department, "approval-check");
    }
    return goToMany(
      ...input.adjustments.map((a) => StepMovement.of(new StepRef("CheckApproval"), a)),
      StepMovement.of(new StepRef("FinalizeRound"), input),
    );
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Asks the approval service to check one adjustment; the call can take hours."
class CheckApproval implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "CheckApproval";
  }
  public getStepOptions(): StepOptions {
    return {
      // The service answers within 4 hours; leave room above that for one call.
      executeMethodTimeoutMs: 4 * HOUR + 30 * MINUTE,
      heartbeatTimeoutMs: 4 * HOUR + 30 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailApproval")),
    };
  }
  public async execute(context: AsyncContext, a: Adjustment): Promise<StepDecision> {
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(4 * HOUR + 15 * MINUTE)]);
    const reply = await postOk("/approvals/checks", { department: a.department, amount_usd: a.amountUsd }, signal);
    if (reply.result === "passed") {
      stages.set(context, a.department, "waiting-for-sheet");
      return goTo(new StepRef("AcquireSheet"), a);
    }
    conclude(context, {
      department: a.department,
      amountUsd: a.amountUsd,
      outcome: "failed",
      detail: `approval not granted (result: ${String(reply.result)}); nothing was applied`,
      startedAt: null,
      finishedAt: null,
    });
    return deadEnd();
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Waits for the single sheet turn, so only one adjustment is between draft and save."
class AcquireSheet implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "AcquireSheet";
  }
  public waitFor(_context: Context, _a: Adjustment): Wait {
    return Wait.until(sheetTurn.forOne());
  }
  public execute(context: Context, a: Adjustment): StepDecision {
    stages.set(context, a.department, "open-draft");
    return goTo(new StepRef("OpenDraft"), { ...a, startedAt: new Date().toISOString() });
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Opens a revision draft in the spreadsheet service."
class OpenDraft implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "OpenDraft";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailApplication-open-draft")),
    };
  }
  public async execute(context: AsyncContext, a: ApplyInput): Promise<StepDecision> {
    await postOk("/spreadsheet/revision-drafts", { department: a.department, amount_usd: a.amountUsd }, context.cancellationSignal);
    stages.set(context, a.department, "compute");
    return goTo(new StepRef("ComputeFigures"), a);
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Computes the revised figures; an obsolete adjustment is withdrawn."
class ComputeFigures implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "ComputeFigures";
  }
  public getStepOptions(): StepOptions {
    // One compute call answers within 5 minutes.
    return {
      executeMethodTimeoutMs: 10 * MINUTE,
      heartbeatTimeoutMs: 10 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailApplication-compute")),
    };
  }
  public async execute(context: AsyncContext, a: ApplyInput): Promise<StepDecision> {
    const reply = await postJson("/spreadsheet/revision-drafts/compute", { department: a.department }, context.cancellationSignal);
    if (reply.status === 409 && reply.body.outcome === "obsolete") {
      return goTo(new StepRef("WithdrawAdjustment"), a);
    }
    if (reply.status !== 200) {
      throw new Error(`compute answered ${reply.status}: ${JSON.stringify(reply.body)}`);
    }
    stages.set(context, a.department, "save");
    return goTo(new StepRef("SaveSheet"), a);
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Saves the computed draft, records the outcome and hands the sheet turn on."
class SaveSheet implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "SaveSheet";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailApplication-save")),
    };
  }
  public async execute(context: AsyncContext, a: ApplyInput): Promise<StepDecision> {
    const reply = await postOk("/spreadsheet/revision-drafts/save", { department: a.department }, context.cancellationSignal);
    const version = Number.isFinite(Number(reply.sheet_version)) && reply.sheet_version !== "" ? Number(reply.sheet_version) : undefined;
    conclude(context, {
      department: a.department,
      amountUsd: a.amountUsd,
      outcome: "saved",
      detail: "saved",
      startedAt: a.startedAt,
      finishedAt: new Date().toISOString(),
      ...(version !== undefined ? { sheetVersion: version } : {}),
    });
    sheetTurn.publish(context, "token");
    return deadEnd();
  }
}

// dex:group group-id:conclusion group-label:"Conclusion"
// dex:explanation text:"Records an obsolete adjustment as withdrawn and hands the sheet turn on."
class WithdrawAdjustment implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "WithdrawAdjustment";
  }
  public execute(context: Context, a: ApplyInput): StepDecision {
    conclude(context, {
      department: a.department,
      amountUsd: a.amountUsd,
      outcome: "withdrawn",
      detail: "the spreadsheet service reported the adjustment as obsolete; nothing was saved",
      startedAt: a.startedAt,
      finishedAt: new Date().toISOString(),
    });
    sheetTurn.publish(context, "token");
    return deadEnd();
  }
}

function failApplication(context: Context, a: ApplyInput, stage: string): void {
  conclude(context, {
    department: a.department,
    amountUsd: a.amountUsd,
    outcome: "failed",
    detail: `${stage} failed after 2 attempts: ${context.recoveryError?.detail ?? "unknown error"}`,
    startedAt: a.startedAt,
    finishedAt: new Date().toISOString(),
  });
  sheetTurn.publish(context, "token");
}

// dex:group group-id:conclusion group-label:"Conclusion"
// dex:explanation text:"Records an adjustment whose open-draft stage failed twice and hands the sheet turn on."
class FailOpenDraft implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "FailApplication-open-draft";
  }
  public execute(context: Context, a: ApplyInput): StepDecision {
    failApplication(context, a, "open-draft");
    return deadEnd();
  }
}

// dex:group group-id:conclusion group-label:"Conclusion"
// dex:explanation text:"Records an adjustment whose compute stage failed twice and hands the sheet turn on."
class FailCompute implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "FailApplication-compute";
  }
  public execute(context: Context, a: ApplyInput): StepDecision {
    failApplication(context, a, "compute");
    return deadEnd();
  }
}

// dex:group group-id:conclusion group-label:"Conclusion"
// dex:explanation text:"Records an adjustment whose save stage failed twice and hands the sheet turn on."
class FailSave implements Step<ApplyInput> {
  public readonly inputCodec = applyCodec;
  public getStepType(): string {
    return "FailApplication-save";
  }
  public execute(context: Context, a: ApplyInput): StepDecision {
    failApplication(context, a, "save");
    return deadEnd();
  }
}

// dex:group group-id:conclusion group-label:"Conclusion"
// dex:explanation text:"Records an adjustment whose approval check failed twice; it never held the sheet."
class FailApproval implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "FailApproval";
  }
  public execute(context: Context, a: Adjustment): StepDecision {
    conclude(context, {
      department: a.department,
      amountUsd: a.amountUsd,
      outcome: "failed",
      detail: `approval check failed after 2 attempts: ${context.recoveryError?.detail ?? "unknown error"}`,
      startedAt: null,
      finishedAt: null,
    });
    return deadEnd();
  }
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Once every adjustment is saved, failed or withdrawn, writes the finance report and ends the round."
class FinalizeRound implements Step<RoundInput> {
  public readonly inputCodec = roundCodec;
  public getStepType(): string {
    return "FinalizeRound";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [outcomes] };
  }
  public waitFor(_context: Context, input: RoundInput): Wait {
    return Wait.until(concluded.forN(input.adjustments.length));
  }
  public execute(context: Context, input: RoundInput): StepDecision {
    const rows: Outcome[] = [];
    for (const a of input.adjustments) {
      const o = outcomes.get(context, a.department);
      if (o !== undefined) rows.push(o);
    }
    return gracefulComplete(writeReport(context, rows));
  }
}

// ---------------------------------------------------------------- flow

export class BudgetRevisionRoundFlow implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval = new CheckApproval();
  private readonly acquireSheet = new AcquireSheet();
  private readonly openDraft = new OpenDraft();
  private readonly computeFigures = new ComputeFigures();
  private readonly saveSheet = new SaveSheet();
  private readonly withdraw = new WithdrawAdjustment();
  private readonly failApproval = new FailApproval();
  private readonly failOpen = new FailOpenDraft();
  private readonly failCompute = new FailCompute();
  private readonly failSave = new FailSave();
  private readonly finalizeRound = new FinalizeRound();

  public getFlowType(): string {
    return "BudgetRevisionRoundFlow";
  }

  public getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval,
      this.acquireSheet,
      this.openDraft,
      this.computeFigures,
      this.saveSheet,
      this.withdraw,
      this.failApproval,
      this.failOpen,
      this.failCompute,
      this.failSave,
      this.finalizeRound,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [roundAdjustments, roundFinished, reportText, reportData, outcomes, stages],
      channels: [concluded, sheetTurn],
    };
  }

  /** Read-only: per-department stage and outcome, and whether the round is finished. */
  public getRoundStatus(context: Context): RPCResult<RoundStatus> {
    const list = roundAdjustments.get(context) ?? [];
    const departments: RoundStatus["departments"][number][] = [];
    for (const a of list) {
      const outcome = outcomes.get(context, a.department);
      const stage = stages.get(context, a.department) ?? "approval-check";
      departments.push({ department: a.department, amountUsd: a.amountUsd, stage, ...(outcome ? { outcome } : {}) });
    }
    return { output: { finished: roundFinished.get(context) === true, departments } };
  }
}

declareRPCMethod(BudgetRevisionRoundFlow, "getRoundStatus", {
  outputCodec: statusCodec,
  loadAttributeMaps: [outcomes, stages],
});
