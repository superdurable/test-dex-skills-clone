import {
  Attribute, Channel, ExecuteFailure, Wait, StepList, StepMovement, StepRef,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { postJson } from "./services.js";

// ---- Types -------------------------------------------------------------------------------

export interface Adjustment {
  readonly department: string;
  readonly amount_usd: number;
}
export interface RoundInput {
  readonly adjustments: readonly Adjustment[];
}
export type Outcome = "saved" | "failed" | "withdrawn" | "rejected";
export interface DepartmentOutcome {
  readonly department: string;
  readonly amount_usd: number;
  readonly outcome: Outcome;
  /** When applying began (draft opening); absent when the adjustment was never applied. */
  readonly started_at?: string;
  /** When applying ended (saved, failed, or withdrawn); absent when never applied. */
  readonly finished_at?: string;
  readonly sheet_version?: number;
  readonly detail?: string;
}
export interface Report {
  readonly finished_at: string;
  readonly outcomes: readonly DepartmentOutcome[];
  readonly text: string;
}
/** Message a check branch hands to the single applier. */
interface CheckMessage {
  readonly department: string;
  readonly amount_usd: number;
  readonly check: "passed" | "rejected" | "failed";
  readonly detail?: string;
}
/** An adjustment travelling through the apply chain. */
interface Item {
  readonly department: string;
  readonly amount_usd: number;
  readonly started_at?: string;
  readonly stage?: "open draft" | "compute" | "save";
  readonly outcome?: Outcome;
  readonly finished_at?: string;
  readonly sheet_version?: number;
  readonly detail?: string;
}
interface Pending {
  readonly pending: number;
}

const json = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (value) => value as T });
const roundInputCodec = json<RoundInput>("RoundInput");
const adjustmentCodec = json<Adjustment>("Adjustment");
const checkMessageCodec = json<CheckMessage>("CheckMessage");
const itemCodec = json<Item>("ApplyItem");
const outcomesCodec = json<DepartmentOutcome[]>("DepartmentOutcomes");
const totalCodec = json<Pending>("Total");

const outcomes = new Attribute("outcomes", outcomesCodec);
const total = new Attribute("total", totalCodec);
const reportText = new Attribute("report-text", stringCodec);
const reportData = new Attribute("report", json<Report>("Report"));
const checked = new Channel("checked-adjustments", checkMessageCodec);

const now = () => new Date().toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Two failed attempts at a stage record the adjustment as failed. */
const TWO_ATTEMPTS = { maximumAttempts: 2, initialIntervalMs: 2_000 } as const;

// ---- Steps -------------------------------------------------------------------------------

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts one approval check per department and the single applier."
class StartRound implements Step<RoundInput> {
  public readonly inputCodec = roundInputCodec;
  public getStepType(): string { return "StartRound"; }
  public execute(context: Context, input: RoundInput): StepDecision {
    outcomes.set(context, []);
    total.set(context, { pending: input.adjustments.length });
    if (input.adjustments.length === 0) return goTo(new StepRef("BuildReport"), {});
    return goToMany(
      ...input.adjustments.map((a) => StepMovement.of(new StepRef("CheckApproval"), a)),
      StepMovement.of(new StepRef("ApplyNext"), { pending: input.adjustments.length }),
    );
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Asks the department's approval service; runs in parallel with every other department."
class CheckApproval implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string { return "CheckApproval"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * HOUR, // service answers within 4 hours
      heartbeatTimeoutMs: 5 * HOUR, // the call is silent until it answers
      executeRetry: { ...TWO_ATTEMPTS, totalDurationMs: 24 * HOUR },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordCheckFailure")),
    };
  }
  public async execute(context: AsyncContext, a: Adjustment): Promise<StepDecision> {
    const res = await postJson("/approvals/checks", { department: a.department, amount_usd: a.amount_usd }, 4.5 * HOUR, context.cancellationSignal);
    if (res.status !== 200) throw new Error(`approval service answered ${res.status}: ${JSON.stringify(res.body)}`);
    const passed = res.body?.result === "passed";
    checked.publish(context, {
      department: a.department,
      amount_usd: a.amount_usd,
      check: passed ? "passed" : "rejected",
      detail: passed ? undefined : `approval result: ${String(res.body?.result)}`,
    });
    return deadEnd();
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Reports a department whose approval check could not be completed."
class RecordCheckFailure implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string { return "RecordCheckFailure"; }
  public execute(context: Context, a: Adjustment): StepDecision {
    checked.publish(context, {
      department: a.department,
      amount_usd: a.amount_usd,
      check: "failed",
      detail: `approval check failed: ${context.recoveryError?.detail ?? "unknown"}`,
    });
    return deadEnd();
  }
}

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Takes the next checked adjustment; only this chain applies, so drafts never overlap."
class ApplyNext implements Step<Pending> {
  public readonly inputCodec = totalCodec;
  public getStepType(): string { return "ApplyNext"; }
  public waitFor(_context: Context, _input: Pending): Wait { return Wait.until(checked.forOne()); }
  public execute(context: Context, input: Pending): StepDecision {
    const [m] = checked.results(context);
    if (m === undefined) throw new Error("no message");
    if (m.check === "passed") {
      return goTo(new StepRef("OpenDraft"), { department: m.department, amount_usd: m.amount_usd, started_at: now(), stage: "open draft" } satisfies Item);
    }
    return goTo(new StepRef("RecordOutcome"), {
      department: m.department, amount_usd: m.amount_usd,
      outcome: m.check === "rejected" ? "rejected" : "failed", detail: m.detail,
    } satisfies Item);
  }
}

const applyOptions = (timeoutMs: number): StepOptions => ({
  executeMethodTimeoutMs: timeoutMs,
  heartbeatTimeoutMs: timeoutMs,
  executeRetry: TWO_ATTEMPTS,
  executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordApplyFailure")),
});

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Opens the revision draft in the spreadsheet service."
class OpenDraft implements Step<Item> {
  public readonly inputCodec = itemCodec;
  public getStepType(): string { return "OpenDraft"; }
  public getStepOptions(): StepOptions { return applyOptions(2 * MINUTE); }
  public async execute(context: AsyncContext, item: Item): Promise<StepDecision> {
    const res = await postJson("/spreadsheet/revision-drafts", { department: item.department, amount_usd: item.amount_usd }, MINUTE, context.cancellationSignal);
    if (res.status !== 200) throw new Error(`open draft answered ${res.status}: ${JSON.stringify(res.body)}`);
    return goTo(new StepRef("ComputeFigures"), { ...item, stage: "compute" } satisfies Item);
  }
}

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Computes the revised figures; an obsolete adjustment is withdrawn."
class ComputeFigures implements Step<Item> {
  public readonly inputCodec = itemCodec;
  public getStepType(): string { return "ComputeFigures"; }
  public getStepOptions(): StepOptions { return applyOptions(10 * MINUTE); } // service answers within 5 minutes
  public async execute(context: AsyncContext, item: Item): Promise<StepDecision> {
    const res = await postJson("/spreadsheet/revision-drafts/compute", { department: item.department }, 8 * MINUTE, context.cancellationSignal);
    if (res.status === 409 && res.body?.outcome === "obsolete") {
      return goTo(new StepRef("RecordOutcome"), { ...item, outcome: "withdrawn", finished_at: now(), detail: "adjustment is obsolete" } satisfies Item);
    }
    if (res.status !== 200) throw new Error(`compute answered ${res.status}: ${JSON.stringify(res.body)}`);
    return goTo(new StepRef("SaveSheet"), { ...item, stage: "save" } satisfies Item);
  }
}

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Saves the computed sheet; a failed save is retried without computing again."
class SaveSheet implements Step<Item> {
  public readonly inputCodec = itemCodec;
  public getStepType(): string { return "SaveSheet"; }
  public getStepOptions(): StepOptions { return applyOptions(2 * MINUTE); }
  public async execute(context: AsyncContext, item: Item): Promise<StepDecision> {
    const res = await postJson("/spreadsheet/revision-drafts/save", { department: item.department }, MINUTE, context.cancellationSignal);
    if (res.status !== 200) throw new Error(`save answered ${res.status}: ${JSON.stringify(res.body)}`);
    return goTo(new StepRef("RecordOutcome"), { ...item, outcome: "saved", finished_at: now(), sheet_version: res.body?.sheet_version } satisfies Item);
  }
}

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Marks an adjustment failed after two failed attempts at a stage, then moves on."
class RecordApplyFailure implements Step<Item> {
  public readonly inputCodec = itemCodec;
  public getStepType(): string { return "RecordApplyFailure"; }
  public execute(context: Context, item: Item): StepDecision {
    return goTo(new StepRef("RecordOutcome"), {
      ...item, outcome: "failed", finished_at: now(),
      detail: `${item.stage ?? "apply"} failed after 2 attempts: ${context.recoveryError?.detail ?? "unknown"}`,
    } satisfies Item);
  }
}

// dex:group group-id:apply group-label:"Apply one at a time"
// dex:explanation text:"Records a department's final outcome, then takes the next one or ends the round."
class RecordOutcome implements Step<Item> {
  public readonly inputCodec = itemCodec;
  public getStepType(): string { return "RecordOutcome"; }
  public execute(context: Context, item: Item): StepDecision {
    const all = [...(outcomes.get(context) ?? [])];
    if (!all.some((o) => o.department === item.department)) {
      all.push({
        department: item.department, amount_usd: item.amount_usd, outcome: item.outcome ?? "failed",
        started_at: item.started_at, finished_at: item.finished_at, sheet_version: item.sheet_version, detail: item.detail,
      });
      outcomes.set(context, all);
    }
    const remaining = (total.get(context)?.pending ?? 0) - all.length;
    if (remaining > 0) return goTo(new StepRef("ApplyNext"), { pending: remaining } satisfies Pending);
    return goTo(new StepRef("BuildReport"), {});
  }
}

const fmt = (v?: string) => v ?? "-";
function renderReport(rows: readonly DepartmentOutcome[], finishedAt: string): string {
  const lines = [
    "Quarterly budget revision round - report",
    `Round ended: ${finishedAt}`,
    "",
    "Department | Adjustment (USD) | Outcome | Started applying | Finished applying | Notes",
  ];
  for (const r of rows) {
    const notes = [r.sheet_version !== undefined ? `sheet version ${r.sheet_version}` : "", r.detail ?? ""].filter(Boolean).join("; ");
    lines.push(`${r.department} | ${r.amount_usd} | ${r.outcome} | ${fmt(r.started_at)} | ${fmt(r.finished_at)} | ${notes}`);
  }
  const count = (o: Outcome) => rows.filter((r) => r.outcome === o).length;
  lines.push("", `Saved: ${count("saved")}, failed: ${count("failed")}, withdrawn: ${count("withdrawn")}, rejected by approval: ${count("rejected")}`);
  return lines.join("\n");
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Builds the readable round report and completes the round."
class BuildReport implements Step<Record<string, never>> {
  public readonly inputCodec = json<Record<string, never>>("Empty");
  public getStepType(): string { return "BuildReport"; }
  public execute(context: Context, _input: Record<string, never>): StepDecision {
    const rows = outcomes.get(context) ?? [];
    const finishedAt = now();
    const report: Report = { finished_at: finishedAt, outcomes: rows, text: renderReport(rows, finishedAt) };
    reportData.set(context, report);
    reportText.set(context, report.text);
    return gracefulComplete(report);
  }
}

// ---- Flow --------------------------------------------------------------------------------

export class BudgetRevisionRoundFlow implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval = new CheckApproval();
  private readonly recordCheckFailure = new RecordCheckFailure();
  private readonly applyNext = new ApplyNext();
  private readonly openDraft = new OpenDraft();
  private readonly computeFigures = new ComputeFigures();
  private readonly saveSheet = new SaveSheet();
  private readonly recordApplyFailure = new RecordApplyFailure();
  private readonly recordOutcome = new RecordOutcome();
  private readonly buildReport = new BuildReport();

  public getFlowType(): string { return "BudgetRevisionRoundFlow"; }
  public getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval, this.recordCheckFailure, this.applyNext, this.openDraft, this.computeFigures,
      this.saveSheet, this.recordApplyFailure, this.recordOutcome, this.buildReport,
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [outcomes, total, reportText, reportData], channels: [checked] };
  }
}

export const roundAttributes = { outcomes, total, reportText, reportData };
