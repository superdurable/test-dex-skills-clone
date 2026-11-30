import {
  Attribute,
  AttributeMap,
  Channel,
  ExecuteFailure,
  Wait,
  StepList,
  StepMovement,
  StepRef,
  deadEnd,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { postJson, SERVICE_ERROR_OBSOLETE, ServiceError } from "./services.js";

// ---------------------------------------------------------------- types

export interface Adjustment {
  readonly department: string;
  readonly amountUsd: number;
}

export interface Round {
  readonly roundId: string;
  readonly adjustments: readonly Adjustment[];
}

/** An adjustment that holds the apply turn; startedAt is when its apply began. */
interface ApplyItem extends Adjustment {
  readonly startedAt: string;
  readonly draftNumber?: string;
}

export type DepartmentStatus =
  | "checking-approval"
  | "waiting-for-turn"
  | "applying"
  | "saved"
  | "failed"
  | "withdrawn";

export interface DepartmentRecord {
  readonly department: string;
  readonly amountUsd: number;
  readonly status: DepartmentStatus;
  /** Stage the department is in or ended at: approval, waiting-for-turn, open-draft, compute, save. */
  readonly stage: string;
  readonly reason?: string;
  /** When applying began (turn taken); absent when the adjustment was never applied. */
  readonly applyStartedAt?: string;
  /** When applying ended in saved, failed, or withdrawn; absent when never applied. */
  readonly applyFinishedAt?: string;
  readonly sheetVersion?: number;
}

export interface RoundReport {
  readonly roundId: string;
  readonly generatedAt: string;
  readonly totals: { saved: number; failed: number; withdrawn: number };
  readonly departments: readonly DepartmentRecord[];
  /** Plain-text version for finance staff. */
  readonly text: string;
}

export interface RoundState {
  readonly roundId: string;
  readonly phase: "running" | "finished";
  readonly departments: readonly DepartmentRecord[];
  readonly report?: RoundReport;
}

// ---------------------------------------------------------------- state

const adjustmentCodec = jsonCodec<Adjustment>({
  typeName: "Adjustment",
  decode: (value) => {
    const c = value as Partial<Adjustment>;
    if (typeof c.department !== "string" || typeof c.amountUsd !== "number") throw new TypeError("invalid Adjustment");
    return { department: c.department, amountUsd: c.amountUsd };
  },
});

const departments = new AttributeMap("departments", jsonCodec<DepartmentRecord>());
const roundId = new Attribute("round-id", jsonCodec<string>());
const reportAttr = new Attribute("report", jsonCodec<RoundReport>());
/** Single token: whoever consumes it may be between opening a draft and saving it. */
const applyTurn = new Channel("apply-turn", jsonCodec<string>());
/** One message per department that reached saved, failed, or withdrawn. */
const finished = new Channel("finished", jsonCodec<string>());

function now(): string {
  return new Date().toISOString();
}

function putRecord(context: Context, record: DepartmentRecord): void {
  departments.set(context, record.department, record);
}

function endApplied(
  context: Context,
  item: ApplyItem,
  status: "saved" | "failed" | "withdrawn",
  stage: string,
  extra: { reason?: string; sheetVersion?: number } = {},
): StepDecision {
  putRecord(context, {
    department: item.department,
    amountUsd: item.amountUsd,
    status,
    stage,
    applyStartedAt: item.startedAt,
    applyFinishedAt: now(),
    ...extra,
  });
  // Return the turn on EVERY exit so a failed or withdrawn adjustment never blocks the others.
  applyTurn.publish(context, "turn");
  finished.publish(context, item.department);
  return deadEnd();
}

function endNotApplied(context: Context, adj: Adjustment, stage: string, reason: string): StepDecision {
  putRecord(context, {
    department: adj.department,
    amountUsd: adj.amountUsd,
    status: "failed",
    stage,
    reason,
  });
  finished.publish(context, adj.department);
  return deadEnd();
}

function failureDetail(context: Context): string {
  return context.recoveryError?.detail ?? "retries exhausted";
}

// 2 attempts in total per stage.
const TWO_ATTEMPTS = { maximumAttempts: 2 } as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------- steps

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Seeds every department, puts the single apply turn in place and starts all approval checks at once."
class StartRound implements Step<Round> {
  public readonly inputCodec = jsonCodec<Round>();
  public getStepType(): string {
    return "StartRound";
  }
  public execute(context: Context, round: Round): StepDecision {
    roundId.set(context, round.roundId);
    for (const a of round.adjustments) {
      putRecord(context, {
        department: a.department,
        amountUsd: a.amountUsd,
        status: "checking-approval",
        stage: "approval",
      });
    }
    if (round.adjustments.length === 0) {
      return goTo(new StepRef("CollectOutcomes"), { count: 0 });
    }
    applyTurn.publish(context, "turn");
    return goToMany(
      StepMovement.of(new StepRef("CollectOutcomes"), { count: round.adjustments.length }),
      ...round.adjustments.map((a) => StepMovement.of(new StepRef("CheckApproval"), a)),
    );
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Asks the approval service whether the department's adjustment passes; all departments run in parallel."
class CheckApproval implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "CheckApproval";
  }
  public getStepOptions(): StepOptions {
    return {
      // One call answers within 4h and stays silent meanwhile, so the heartbeat timeout must cover it.
      executeMethodTimeoutMs: 5 * HOUR,
      heartbeatTimeoutMs: 5 * HOUR,
      executeRetry: { ...TWO_ATTEMPTS, totalDurationMs: 12 * HOUR },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("ApprovalFailed")),
    };
  }
  public async execute(context: AsyncContext, adj: Adjustment): Promise<StepDecision> {
    const url = approvalUrl();
    const body = await postJson(`${url}/approvals/checks`, { department: adj.department, amount_usd: adj.amountUsd }, {
      signal: context.cancellationSignal,
    });
    if (body.result !== "passed") {
      return endNotApplied(context, adj, "approval", `approval not passed (result: ${String(body.result)})`);
    }
    putRecord(context, {
      department: adj.department,
      amountUsd: adj.amountUsd,
      status: "waiting-for-turn",
      stage: "waiting-for-turn",
    });
    return goTo(new StepRef("AwaitTurn"), adj);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Records an adjustment whose approval check kept failing; nothing is applied."
class ApprovalFailed implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "ApprovalFailed";
  }
  public execute(context: Context, adj: Adjustment): StepDecision {
    return endNotApplied(context, adj, "approval", `approval check failed: ${failureDetail(context)}`);
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Waits for the single apply turn so only one adjustment is between opening a draft and saving it."
class AwaitTurn implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string {
    return "AwaitTurn";
  }
  public waitFor(): Wait {
    return Wait.until(applyTurn.forOne());
  }
  public execute(context: Context, adj: Adjustment): StepDecision {
    const startedAt = now();
    putRecord(context, {
      department: adj.department,
      amountUsd: adj.amountUsd,
      status: "applying",
      stage: "open-draft",
      applyStartedAt: startedAt,
    });
    return goTo(new StepRef("OpenDraft"), { ...adj, startedAt } satisfies ApplyItem);
  }
}

const applyItemCodec = jsonCodec<ApplyItem>();

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Opens a revision draft in the spreadsheet service."
class OpenDraft implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "OpenDraft";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("OpenDraftFailed")),
    };
  }
  public async execute(context: AsyncContext, item: ApplyItem): Promise<StepDecision> {
    const body = await postJson(`${sheetUrl()}/spreadsheet/revision-drafts`, {
      department: item.department,
      amount_usd: item.amountUsd,
    }, { signal: context.cancellationSignal });
    putRecord(context, {
      department: item.department,
      amountUsd: item.amountUsd,
      status: "applying",
      stage: "compute",
      applyStartedAt: item.startedAt,
    });
    return goTo(new StepRef("ComputeFigures"), { ...item, draftNumber: String(body.draft_number ?? "") });
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Records an adjustment whose draft could not be opened and hands the turn on."
class OpenDraftFailed implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "OpenDraftFailed";
  }
  public execute(context: Context, item: ApplyItem): StepDecision {
    return endApplied(context, item, "failed", "open-draft", { reason: `open draft failed: ${failureDetail(context)}` });
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Computes the revised figures; an obsolete adjustment is withdrawn and nothing is saved."
class ComputeFigures implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "ComputeFigures";
  }
  public getStepOptions(): StepOptions {
    return {
      // One call answers within 5 minutes.
      executeMethodTimeoutMs: 10 * MINUTE,
      heartbeatTimeoutMs: 10 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("ComputeFailed")),
    };
  }
  public async execute(context: AsyncContext, item: ApplyItem): Promise<StepDecision> {
    try {
      await postJson(`${sheetUrl()}/spreadsheet/revision-drafts/compute`, { department: item.department }, {
        signal: context.cancellationSignal,
      });
    } catch (error) {
      if (error instanceof ServiceError && error.outcome === SERVICE_ERROR_OBSOLETE) {
        return endApplied(context, item, "withdrawn", "compute", { reason: "adjustment is obsolete" });
      }
      throw error;
    }
    putRecord(context, {
      department: item.department,
      amountUsd: item.amountUsd,
      status: "applying",
      stage: "save",
      applyStartedAt: item.startedAt,
    });
    return goTo(new StepRef("SaveSheet"), item);
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Records an adjustment whose computation kept failing and hands the turn on."
class ComputeFailed implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "ComputeFailed";
  }
  public execute(context: Context, item: ApplyItem): StepDecision {
    return endApplied(context, item, "failed", "compute", { reason: `compute failed: ${failureDetail(context)}` });
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Saves the computed draft as the revised sheet and hands the turn on; a failed save retries without computing again."
class SaveSheet implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "SaveSheet";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
      executeRetry: TWO_ATTEMPTS,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("SaveFailed")),
    };
  }
  public async execute(context: AsyncContext, item: ApplyItem): Promise<StepDecision> {
    const body = await postJson(`${sheetUrl()}/spreadsheet/revision-drafts/save`, { department: item.department }, {
      signal: context.cancellationSignal,
    });
    const version = typeof body.sheet_version === "number" ? body.sheet_version : undefined;
    return endApplied(context, item, "saved", "save", version === undefined ? {} : { sheetVersion: version });
  }
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Records an adjustment whose save kept failing and hands the turn on."
class SaveFailed implements Step<ApplyItem> {
  public readonly inputCodec = applyItemCodec;
  public getStepType(): string {
    return "SaveFailed";
  }
  public execute(context: Context, item: ApplyItem): StepDecision {
    return endApplied(context, item, "failed", "save", { reason: `save failed: ${failureDetail(context)}` });
  }
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Waits until every department is saved, failed or withdrawn, then completes the round with the report."
class CollectOutcomes implements Step<{ count: number }> {
  public getStepType(): string {
    return "CollectOutcomes";
  }
  public getStepOptions(): StepOptions {
    return { executeLoadAttributeMaps: [departments] };
  }
  public waitFor(_context: Context, input: { count: number }): Wait {
    return input.count === 0 ? Wait.until(finished.range(0, 1)) : Wait.until(finished.forN(input.count));
  }
  public execute(context: Context): StepDecision {
    const records = departments
      .getAllInstanceKeys(context)
      .map((key) => departments.get(context, key))
      .filter((r): r is DepartmentRecord => r !== undefined)
      .sort((a, b) => a.department.localeCompare(b.department));
    const report = buildReport(roundId.get(context) ?? "", records);
    reportAttr.set(context, report);
    return gracefulComplete(report);
  }
}

function buildReport(id: string, records: readonly DepartmentRecord[]): RoundReport {
  const totals = { saved: 0, failed: 0, withdrawn: 0 };
  for (const r of records) {
    if (r.status === "saved" || r.status === "failed" || r.status === "withdrawn") totals[r.status]++;
  }
  const generatedAt = now();
  const lines = [
    `Budget revision round ${id}`,
    `Report generated ${generatedAt}`,
    `Saved: ${totals.saved}, Failed: ${totals.failed}, Withdrawn: ${totals.withdrawn}`,
    "",
  ];
  for (const r of records) {
    const applied = r.applyStartedAt
      ? `applying started ${r.applyStartedAt}, finished ${r.applyFinishedAt ?? "-"}`
      : "never applied (no apply start/finish)";
    const detail = r.reason ? ` - ${r.reason}` : r.sheetVersion !== undefined ? ` - sheet version ${r.sheetVersion}` : "";
    lines.push(`${r.department}: ${r.status.toUpperCase()} (amount ${r.amountUsd} USD; ${applied})${detail}`);
  }
  return { roundId: id, generatedAt, totals, departments: records, text: lines.join("\n") };
}

// ---------------------------------------------------------------- flow

function approvalUrl(): string {
  return servicesUrl();
}
function sheetUrl(): string {
  return servicesUrl();
}
function servicesUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/+$/, "");
}

export class RevisionRoundFlow implements Flow<Round> {
  private readonly startRound = new StartRound();
  private readonly checkApproval = new CheckApproval();
  private readonly approvalFailed = new ApprovalFailed();
  private readonly awaitTurn = new AwaitTurn();
  private readonly openDraft = new OpenDraft();
  private readonly openDraftFailed = new OpenDraftFailed();
  private readonly computeFigures = new ComputeFigures();
  private readonly computeFailed = new ComputeFailed();
  private readonly saveSheet = new SaveSheet();
  private readonly saveFailed = new SaveFailed();
  private readonly collectOutcomes = new CollectOutcomes();

  public getFlowType(): string {
    return "RevisionRoundFlow";
  }

  public getSteps(): StepList<Round> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval,
      this.approvalFailed,
      this.awaitTurn,
      this.openDraft,
      this.openDraftFailed,
      this.computeFigures,
      this.computeFailed,
      this.saveSheet,
      this.saveFailed,
      this.collectOutcomes,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundId, reportAttr, departments], channels: [applyTurn, finished] };
  }

  /** Read-only: current per-department state and, once finished, the report. */
  @rpc({ loadAttributeMaps: [departments] })
  public getRoundState(context: Context): RPCResult<RoundState> {
    const records = departments
      .getAllInstanceKeys(context)
      .map((key) => departments.get(context, key))
      .filter((r): r is DepartmentRecord => r !== undefined)
      .sort((a, b) => a.department.localeCompare(b.department));
    const report = reportAttr.get(context);
    return {
      output: {
        roundId: roundId.get(context) ?? "",
        phase: report ? "finished" : "running",
        departments: records,
        ...(report ? { report } : {}),
      },
    };
  }
}
