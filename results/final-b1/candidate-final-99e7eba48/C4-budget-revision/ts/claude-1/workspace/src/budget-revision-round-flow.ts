import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  Join,
  StepList,
  StepMovement,
  Wait,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  joinRoundCodec,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { ApprovalService, SpreadsheetService } from "./services.js";

// ---------------------------------------------------------------------------
// Business types
// ---------------------------------------------------------------------------

/** One department head's adjustment. The three flags only drive the fake spreadsheet service. */
export interface Adjustment {
  readonly department: string;
  /** Signed change to the regional budget balance, in cents. */
  readonly amountCents: number;
  readonly note?: string;
  /** Test flag: the spreadsheet service fails to open the revision draft. */
  readonly failOpenDraft?: boolean;
  /** Test flag: the spreadsheet service reports the adjustment obsolete while computing. */
  readonly obsolete?: boolean;
  /** Test flag: the spreadsheet service fails to save the revised sheet. */
  readonly failSave?: boolean;
}

/** Start input of one quarterly revision round: one adjustment per department head. */
export interface RoundRequest {
  readonly adjustments: Adjustment[];
}

export type OutcomeKind = "saved" | "failed" | "withdrawn";

/** What happened to one department's adjustment. Times are UTC ISO strings, null when never applied. */
export interface DepartmentOutcome {
  readonly index: number;
  readonly department: string;
  readonly outcome: OutcomeKind;
  readonly detail: string;
  readonly startedApplyingAt: string | null;
  readonly finishedApplyingAt: string | null;
}

interface CheckWork {
  readonly index: number;
  readonly adjustment: Adjustment;
  readonly round: JoinRound;
}

/** The department owns the revision slot; `startedAt` is when the slot was granted. */
interface SlotWork extends CheckWork {
  readonly startedAt: string;
}

interface DraftWork extends SlotWork {
  readonly draftId: string;
}

interface ComputedWork extends DraftWork {
  readonly revisedBalanceCents: number;
}

interface SavedWork extends ComputedWork {
  readonly sheetVersion: string;
}

// ---------------------------------------------------------------------------
// Durable state
// ---------------------------------------------------------------------------

// dex:indexed-attribute attribute-key:round-status index-key:keyword1 index-type:keyword value-type:string description:"Round status: running or complete"
const roundStatus = new Attribute("round-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
/** Finance-readable report, written once when every adjustment has an outcome. */
const roundReport = new Attribute("round-report", stringCodec);
/** Exactly one token: whoever holds it is between opening a draft and saving it. */
const revisionSlot = new Channel("revision-slot", stringCodec);
/** One result per department; the round ends when all have reported. */
const outcomes = new Join("department-outcome", jsonCodec<DepartmentOutcome>());

// ---------------------------------------------------------------------------
// Time budgets
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Two failed attempts at any stage record the adjustment as failed. */
const MAXIMUM_ATTEMPTS = 2;

const CHECK_CALL_TIMEOUT_MS = 12 * HOUR_MS;
const COMPUTE_CALL_TIMEOUT_MS = 15 * MINUTE_MS;
const SHORT_CALL_TIMEOUT_MS = MINUTE_MS;

function outcomeOf(
  context: Context,
  work: CheckWork,
  outcome: OutcomeKind,
  detail: string,
  startedApplyingAt: string | null,
): DepartmentOutcome {
  return {
    index: work.index,
    department: work.adjustment.department,
    outcome,
    detail,
    startedApplyingAt,
    finishedApplyingAt: startedApplyingAt === null ? null : context.firstAttemptAt.toISOString(),
  };
}

function failureDetail(stage: string, context: Context): string {
  return `${stage} failed after ${MAXIMUM_ATTEMPTS} attempts: ${context.recoveryError?.detail ?? "unknown error"}`;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

// dex:group group-id:start group-label:"Start round"
// dex:explanation text:"Validate the adjustments, place the single revision slot, and start one branch per department."
class StartRevisionRound implements Step<RoundRequest> {
  public getStepType(): string {
    return "StartRevisionRound";
  }

  public execute(context: Context, request: RoundRequest): StepDecision {
    const names = request.adjustments.map((adjustment) => adjustment.department.trim());
    if (names.some((name) => name === "") || new Set(names).size !== names.length) {
      roundStatus.set(context, "rejected");
      return forceFail("every adjustment needs its own non-empty department name");
    }
    if (request.adjustments.length === 0) {
      roundStatus.set(context, "complete");
      roundReport.set(context, "Budget revision round: no adjustments were submitted.");
      return gracefulComplete([] as DepartmentOutcome[]);
    }
    roundStatus.set(context, "running");
    // Exactly one token, published before any branch can wait for it.
    revisionSlot.publish(context, "slot");
    return goToMany(
      ...outcomes.fork(
        context,
        request.adjustments.map(
          (adjustment, index) => (round: JoinRound) => StepMovement.of(CheckApproval, { index, adjustment, round }),
        ),
        (round) => StepMovement.of(AwaitRoundOutcomes, round),
      ),
    );
  }
}

// dex:group group-id:approval group-label:"Approval check"
// dex:explanation text:"Ask the department's approval service whether the adjustment may be applied."
class CheckApproval implements Step<CheckWork> {
  public constructor(private readonly approvals: ApprovalService) {}

  public getStepType(): string {
    return "CheckApproval";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: CHECK_CALL_TIMEOUT_MS,
      heartbeatTimeoutMs: CHECK_CALL_TIMEOUT_MS,
      executeRetry: {
        maximumAttempts: MAXIMUM_ATTEMPTS,
        totalDurationMs: MAXIMUM_ATTEMPTS * CHECK_CALL_TIMEOUT_MS + HOUR_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordCheckFailure),
    };
  }

  public async execute(context: AsyncContext, work: CheckWork): Promise<StepDecision> {
    const result = await this.approvals.checkAdjustment(
      work.adjustment,
      `${context.flowId}:${work.index}:check`,
      context.cancellationSignal,
    );
    if (!result.approved) {
      return outcomes.endBranch(
        context,
        work.round,
        outcomeOf(context, work, "failed", `not approved: ${result.reason ?? "no reason given"}`, null),
      );
    }
    return goTo(EnterRevisionSlot, work);
  }
}

// dex:group group-id:approval group-label:"Approval check"
// dex:explanation text:"Record that the approval check could not be completed; the other departments go on."
class RecordCheckFailure implements Step<CheckWork> {
  public getStepType(): string {
    return "RecordCheckFailure";
  }

  public execute(context: Context, work: CheckWork): StepDecision {
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "failed", failureDetail("approval check", context), null),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Wait for the revision slot, then hand over to the first working Step without doing any work."
class EnterRevisionSlot implements Step<CheckWork> {
  public getStepType(): string {
    return "EnterRevisionSlot";
  }

  public getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RecordSlotFailure) };
  }

  public waitFor(_context: Context, _work: CheckWork): Wait {
    return Wait.until(revisionSlot.forOne());
  }

  public execute(context: Context, work: CheckWork): StepDecision {
    // Pure handoff: the slot was granted when this execution became pending.
    return goTo(OpenDraft, { ...work, startedAt: context.firstAttemptAt.toISOString() });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record that the hand-over failed."
class RecordSlotFailure implements Step<CheckWork> {
  public getStepType(): string {
    return "RecordSlotFailure";
  }

  public execute(context: Context, work: CheckWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "failed", failureDetail("entering the revision slot", context), context.firstAttemptAt.toISOString()),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft implements Step<SlotWork> {
  public constructor(private readonly spreadsheets: SpreadsheetService) {}

  public getStepType(): string {
    return "OpenDraft";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SHORT_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: MAXIMUM_ATTEMPTS, totalDurationMs: 10 * MINUTE_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordOpenDraftFailure),
    };
  }

  public async execute(context: AsyncContext, work: SlotWork): Promise<StepDecision> {
    const draft = await this.spreadsheets.openDraft(
      work.adjustment,
      `${context.flowId}:${work.index}:open`,
      context.cancellationSignal,
    );
    return goTo(ComputeRevision, { ...work, draftId: draft.draftId });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record that the draft could not be opened."
class RecordOpenDraftFailure implements Step<SlotWork> {
  public getStepType(): string {
    return "RecordOpenDraftFailure";
  }

  public execute(context: Context, work: SlotWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "failed", failureDetail("opening the draft", context), work.startedAt),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Compute the revised figures in the draft; this slow call may report the adjustment obsolete."
class ComputeRevision implements Step<DraftWork> {
  public constructor(private readonly spreadsheets: SpreadsheetService) {}

  public getStepType(): string {
    return "ComputeRevision";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: COMPUTE_CALL_TIMEOUT_MS,
      heartbeatTimeoutMs: COMPUTE_CALL_TIMEOUT_MS,
      executeRetry: {
        maximumAttempts: MAXIMUM_ATTEMPTS,
        totalDurationMs: MAXIMUM_ATTEMPTS * COMPUTE_CALL_TIMEOUT_MS + 5 * MINUTE_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(RecordComputeFailure),
    };
  }

  public async execute(context: AsyncContext, work: DraftWork): Promise<StepDecision> {
    const result = await this.spreadsheets.computeRevision(work.draftId, work.adjustment, context.cancellationSignal);
    if (result.status === "obsolete") {
      return goTo(RecordWithdrawn, work);
    }
    return goTo(SaveRevision, { ...work, revisedBalanceCents: result.revisedBalanceCents });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record that the revision could not be computed."
class RecordComputeFailure implements Step<DraftWork> {
  public getStepType(): string {
    return "RecordComputeFailure";
  }

  public execute(context: Context, work: DraftWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "failed", failureDetail("computing the revision", context), work.startedAt),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record the adjustment as withdrawn because it is obsolete; nothing is saved."
class RecordWithdrawn implements Step<DraftWork> {
  public getStepType(): string {
    return "RecordWithdrawn";
  }

  public execute(context: Context, work: DraftWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "withdrawn", "reported obsolete while computing; nothing was saved", work.startedAt),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Save the revised sheet; a failed save is retried without computing again."
class SaveRevision implements Step<ComputedWork> {
  public constructor(private readonly spreadsheets: SpreadsheetService) {}

  public getStepType(): string {
    return "SaveRevision";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SHORT_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: MAXIMUM_ATTEMPTS, totalDurationMs: 10 * MINUTE_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordSaveFailure),
    };
  }

  public async execute(context: AsyncContext, work: ComputedWork): Promise<StepDecision> {
    const saved = await this.spreadsheets.saveSheet(
      work.draftId,
      work.adjustment,
      work.revisedBalanceCents,
      `${context.flowId}:${work.index}:save`,
      context.cancellationSignal,
    );
    return goTo(RecordSaved, { ...work, sheetVersion: saved.sheetVersion });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record that the revised sheet could not be saved."
class RecordSaveFailure implements Step<ComputedWork> {
  public getStepType(): string {
    return "RecordSaveFailure";
  }

  public execute(context: Context, work: ComputedWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "failed", failureDetail("saving the sheet", context), work.startedAt),
    );
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Return the revision slot and record the adjustment as saved."
class RecordSaved implements Step<SavedWork> {
  public getStepType(): string {
    return "RecordSaved";
  }

  public execute(context: Context, work: SavedWork): StepDecision {
    revisionSlot.publish(context, "slot");
    return outcomes.endBranch(
      context,
      work.round,
      outcomeOf(context, work, "saved", `saved as ${work.sheetVersion}; revised balance ${formatCents(work.revisedBalanceCents)}`, work.startedAt),
    );
  }
}

// dex:group group-id:report group-label:"Round report"
// dex:explanation text:"Wait until every department has an outcome, then write the report and end the round."
class AwaitRoundOutcomes implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;

  public getStepType(): string {
    return "AwaitRoundOutcomes";
  }

  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(outcomes.forAllBranches(round));
  }

  public execute(context: Context, round: JoinRound): StepDecision {
    const results = [...outcomes.branchResults(context, round)].sort((a, b) => a.index - b.index);
    roundReport.set(context, renderReport(context.flowId, results));
    roundStatus.set(context, "complete");
    return gracefulComplete(results);
  }
}

// ---------------------------------------------------------------------------
// Report rendering
// ---------------------------------------------------------------------------

function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100).toLocaleString("en-US")}.${String(absolute % 100).padStart(2, "0")}`;
}

function renderReport(flowId: string, results: readonly DepartmentOutcome[]): string {
  const count = (kind: OutcomeKind) => results.filter((result) => result.outcome === kind).length;
  const lines = [
    `Budget revision round ${flowId}`,
    `${results.length} adjustments: ${count("saved")} saved, ${count("withdrawn")} withdrawn, ${count("failed")} failed`,
    "Times are UTC; '-' means the adjustment never started being applied.",
    "",
  ];
  for (const result of results) {
    lines.push(
      `${result.department}: ${result.outcome.toUpperCase()}`,
      `  started applying:  ${result.startedApplyingAt ?? "-"}`,
      `  finished applying: ${result.finishedApplyingAt ?? "-"}`,
      `  detail: ${result.detail}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------

export class BudgetRevisionRoundFlow implements Flow<RoundRequest> {
  private readonly startRevisionRound = new StartRevisionRound();
  private readonly checkApproval: CheckApproval;
  private readonly recordCheckFailure = new RecordCheckFailure();
  private readonly enterRevisionSlot = new EnterRevisionSlot();
  private readonly recordSlotFailure = new RecordSlotFailure();
  private readonly openDraft: OpenDraft;
  private readonly recordOpenDraftFailure = new RecordOpenDraftFailure();
  private readonly computeRevision: ComputeRevision;
  private readonly recordComputeFailure = new RecordComputeFailure();
  private readonly recordWithdrawn = new RecordWithdrawn();
  private readonly saveRevision: SaveRevision;
  private readonly recordSaveFailure = new RecordSaveFailure();
  private readonly recordSaved = new RecordSaved();
  private readonly awaitRoundOutcomes = new AwaitRoundOutcomes();

  public constructor(approvals: ApprovalService, spreadsheets: SpreadsheetService) {
    this.checkApproval = new CheckApproval(approvals);
    this.openDraft = new OpenDraft(spreadsheets);
    this.computeRevision = new ComputeRevision(spreadsheets);
    this.saveRevision = new SaveRevision(spreadsheets);
  }

  public getFlowType(): string {
    return "BudgetRevisionRoundFlow";
  }

  public getSteps(): StepList<RoundRequest> {
    return StepList.startStep(this.startRevisionRound).otherSteps(
      this.checkApproval,
      this.recordCheckFailure,
      this.enterRevisionSlot,
      this.recordSlotFailure,
      this.openDraft,
      this.recordOpenDraftFailure,
      this.computeRevision,
      this.recordComputeFailure,
      this.recordWithdrawn,
      this.saveRevision,
      this.recordSaveFailure,
      this.recordSaved,
      this.awaitRoundOutcomes,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundStatus, roundReport], channels: [revisionSlot, outcomes] };
  }

  // The indexed round-status already shows in the run list, so the summary has no extra fields.
  @rpc({ name: "GetDexSummary", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexSummary(_context: Context): RPCResult<Record<string, unknown>> {
    return { output: {} };
  }

  // dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
  // dex:field attribute-key:round-report value-type:string editable:false description:"Report: outcome and apply times per department"
  @rpc({ name: "GetDexDisplay", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "round-status": roundStatus.get(context) ?? null,
        "round-report": roundReport.get(context) ?? null,
      },
    };
  }
}

export { roundReport, roundStatus };
