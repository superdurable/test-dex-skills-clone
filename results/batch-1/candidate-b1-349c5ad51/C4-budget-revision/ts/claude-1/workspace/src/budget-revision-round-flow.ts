import {
  Attribute,
  Channel,
  ExecuteFailure,
  Join,
  StepList,
  StepMovement,
  Wait,
  gracefulComplete,
  goTo,
  goToMany,
  jsonCodec,
  joinRoundCodec,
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
import type { BudgetServices } from "./services.js";

// ---------------------------------------------------------------- types

export interface AdjustmentFlags {
  /** Test flag: the fake spreadsheet service fails to open the draft. */
  readonly failOpenDraft?: boolean;
  /** Test flag: the fake spreadsheet service reports the adjustment obsolete while computing. */
  readonly obsolete?: boolean;
  /** Test flag: the fake spreadsheet service fails the save. */
  readonly failSave?: boolean;
  /** Test flag: the fake approval service rejects the adjustment. */
  readonly rejectCheck?: boolean;
}

export interface Adjustment {
  readonly department: string;
  readonly amountCents: number;
  readonly note?: string;
  readonly flags?: AdjustmentFlags;
}

export interface RoundInput {
  readonly adjustments: Adjustment[];
}

export type AdjustmentOutcomeKind = "saved" | "failed" | "withdrawn";

export interface AdjustmentOutcome {
  readonly index: number;
  readonly department: string;
  readonly outcome: AdjustmentOutcomeKind;
  readonly detail: string;
  /** ISO-8601 UTC. Absent when the adjustment never began to be applied. */
  readonly startedAt?: string;
  /** ISO-8601 UTC, when the adjustment finished being applied (or was given up). */
  readonly finishedAt: string;
}

export interface RoundReport {
  readonly outcomes: AdjustmentOutcome[];
  readonly text: string;
}

/** The input of every step of one department's branch. */
interface BranchTask {
  readonly round: JoinRound;
  readonly index: number;
  readonly adjustment: Adjustment;
  /** True from the moment this branch is about to take, or holds, the single section token. */
  readonly holdsToken: boolean;
  readonly draftId?: string;
  readonly revisedBalanceCents?: number;
  readonly startedAt?: string;
  /** Set only by the step that decides the outcome and hands over to FinishAdjustment. */
  readonly decided?: { readonly outcome: AdjustmentOutcomeKind; readonly detail: string };
}

// ---------------------------------------------------------------- state

const roundStatus = new Attribute("round-status", stringCodec);
const roundReport = new Attribute("round-report", stringCodec);
/** One token: whoever holds it is the only adjustment between opening a draft and saving it. */
const sectionToken = new Channel("section-token", stringCodec);
const adjustmentOutcomes = new Join<AdjustmentOutcome>("adjustment-outcomes", jsonCodec<AdjustmentOutcome>());

const taskCodec = jsonCodec<BranchTask>();

// Two attempts per stage in total.
const STAGE_RETRY = { maximumAttempts: 2, initialIntervalMs: 1_000 } as const;
const HOUR_MS = 60 * 60_000;

function idempotencyKey(context: Context, task: BranchTask, stage: string): string {
  return `${context.flowId}:${task.index}:${task.adjustment.department}:${stage}`;
}

// ---------------------------------------------------------------- steps

// dex:group group-id:start group-label:"Start round"
// dex:explanation text:"Open the round and start one branch per department, plus the final report."
class StartRound implements Step<RoundInput> {
  public readonly inputCodec = jsonCodec<RoundInput>();

  public getStepType(): string {
    return "StartRound";
  }

  public execute(context: Context, input: RoundInput): StepDecision {
    if (input.adjustments.length === 0) {
      const report: RoundReport = buildReport(context.flowId, []);
      roundStatus.set(context, "completed");
      roundReport.set(context, report.text);
      return gracefulComplete(report);
    }
    roundStatus.set(context, "running");
    // Exactly one token, published before any branch waits for it.
    sectionToken.publish(context, "token");
    return goToMany(
      ...adjustmentOutcomes.fork(
        context,
        input.adjustments.map(
          (adjustment, index) => (round: JoinRound) =>
            StepMovement.of(CheckAdjustment, { round, index, adjustment, holdsToken: false } satisfies BranchTask),
        ),
        (round) => StepMovement.of(AwaitAllOutcomes, round),
      ),
    );
  }
}

// dex:group group-id:approval group-label:"Approval check"
// dex:explanation text:"Ask the department's approval service whether the adjustment may be applied."
class CheckAdjustment implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public constructor(private readonly services: BudgetServices) {}

  public getStepType(): string {
    return "CheckAdjustment";
  }

  public getStepOptions(): StepOptions {
    return {
      // A check can take hours.
      executeMethodTimeoutMs: 12 * HOUR_MS,
      heartbeatTimeoutMs: 12 * HOUR_MS,
      executeRetry: STAGE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(FinishAdjustment),
    };
  }

  public async execute(context: AsyncContext, task: BranchTask): Promise<StepDecision> {
    const verdict = await this.services.approval.checkAdjustment(
      task.adjustment,
      idempotencyKey(context, task, "check"),
      context.cancellationSignal,
    );
    if (!verdict.approved) {
      return goTo(FinishAdjustment, {
        ...task,
        decided: { outcome: "failed", detail: `check not passed: ${verdict.reason ?? "rejected"}` },
      });
    }
    // From here the branch is about to queue for the token; every later exit must return it.
    return goTo(EnterSection, { ...task, holdsToken: true });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Take the single section token; hand over only, no protected work."
class EnterSection implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public getStepType(): string {
    return "EnterSection";
  }

  public getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(FinishAdjustment) };
  }

  public waitFor(_context: Context, _task: BranchTask): Wait {
    return Wait.until(sectionToken.forOne());
  }

  public execute(_context: Context, task: BranchTask): StepDecision {
    return goTo(OpenDraft, task);
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
class OpenDraft implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public constructor(private readonly services: BudgetServices) {}

  public getStepType(): string {
    return "OpenDraft";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000,
      executeRetry: STAGE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(FinishAdjustment),
    };
  }

  public async execute(context: AsyncContext, task: BranchTask): Promise<StepDecision> {
    const { draftId } = await this.services.spreadsheet.openDraft(
      task.adjustment,
      idempotencyKey(context, task, "open"),
      context.cancellationSignal,
    );
    // The first attempt of this committed step marks when applying began.
    return goTo(ComputeRevision, { ...task, draftId, startedAt: context.firstAttemptAt.toISOString() });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Compute the revised figures; the service may report the adjustment obsolete."
class ComputeRevision implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public constructor(private readonly services: BudgetServices) {}

  public getStepType(): string {
    return "ComputeRevision";
  }

  public getStepOptions(): StepOptions {
    return {
      // A slow call that can take minutes.
      executeMethodTimeoutMs: 30 * 60_000,
      heartbeatTimeoutMs: 30 * 60_000,
      executeRetry: STAGE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(FinishAdjustment),
    };
  }

  public async execute(context: AsyncContext, task: BranchTask): Promise<StepDecision> {
    const result = await this.services.spreadsheet.computeRevision(
      task.draftId ?? "",
      task.adjustment,
      idempotencyKey(context, task, "compute"),
      context.cancellationSignal,
    );
    if (result.status === "obsolete") {
      return goTo(FinishAdjustment, {
        ...task,
        decided: { outcome: "withdrawn", detail: `obsolete: ${result.reason}` },
      });
    }
    return goTo(SaveRevision, { ...task, revisedBalanceCents: result.revisedBalanceCents });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Save the revised sheet; a failed save retries without computing again."
class SaveRevision implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public constructor(private readonly services: BudgetServices) {}

  public getStepType(): string {
    return "SaveRevision";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000,
      executeRetry: STAGE_RETRY,
      executeFailure: ExecuteFailure.proceedTo(FinishAdjustment),
    };
  }

  public async execute(context: AsyncContext, task: BranchTask): Promise<StepDecision> {
    const { savedVersion } = await this.services.spreadsheet.saveSheet(
      task.draftId ?? "",
      task.revisedBalanceCents ?? 0,
      task.adjustment,
      idempotencyKey(context, task, "save"),
      context.cancellationSignal,
    );
    return goTo(FinishAdjustment, { ...task, decided: { outcome: "saved", detail: `saved as ${savedVersion}` } });
  }
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Record the department's outcome, return the section token if held, and end the branch."
class FinishAdjustment implements Step<BranchTask> {
  public readonly inputCodec = taskCodec;

  public getStepType(): string {
    return "FinishAdjustment";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5, initialIntervalMs: 1_000 } };
  }

  public execute(context: Context, task: BranchTask): StepDecision {
    // Reached directly (decided) or as the failure route of a stage (recoveryError set).
    const decided = task.decided ?? {
      outcome: "failed" as const,
      detail: `gave up after 2 failed attempts: ${context.recoveryError?.detail ?? "unknown error"}`,
    };
    if (task.holdsToken) {
      // Every exit, success or not, hands the token to the next department.
      sectionToken.publish(context, "token");
    }
    return adjustmentOutcomes.endBranch(context, task.round, {
      index: task.index,
      department: task.adjustment.department,
      outcome: decided.outcome,
      detail: decided.detail,
      startedAt: task.startedAt,
      finishedAt: context.firstAttemptAt.toISOString(),
    });
  }
}

// dex:group group-id:report group-label:"Round report"
// dex:explanation text:"Wait until every adjustment is saved, failed, or withdrawn, then publish the report."
class AwaitAllOutcomes implements Step<JoinRound> {
  public readonly inputCodec = joinRoundCodec;

  public getStepType(): string {
    return "AwaitAllOutcomes";
  }

  public waitFor(_context: Context, round: JoinRound): Wait {
    return Wait.until(adjustmentOutcomes.forAllBranches(round));
  }

  public execute(context: Context, round: JoinRound): StepDecision {
    const report = buildReport(context.flowId, adjustmentOutcomes.branchResults(context, round));
    roundReport.set(context, report.text);
    roundStatus.set(context, "completed");
    return gracefulComplete(report);
  }
}

// ---------------------------------------------------------------- report

function buildReport(flowId: string, results: readonly AdjustmentOutcome[]): RoundReport {
  const outcomes = [...results].sort((a, b) => a.index - b.index);
  const count = (kind: AdjustmentOutcomeKind) => outcomes.filter((o) => o.outcome === kind).length;
  const lines = [
    `Budget revision round ${flowId}`,
    `Adjustments: ${outcomes.length}  saved: ${count("saved")}  failed: ${count("failed")}  withdrawn: ${count("withdrawn")}`,
    "Times are UTC.",
    "",
    ...outcomes.map(
      (o) =>
        `${o.department}: ${o.outcome.toUpperCase()} | started ${o.startedAt ?? "never started"} | finished ${o.finishedAt} | ${o.detail}`,
    ),
  ];
  return { outcomes, text: lines.join("\n") };
}

// ---------------------------------------------------------------- flow

export class BudgetRevisionRoundFlow implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkAdjustment: CheckAdjustment;
  private readonly enterSection = new EnterSection();
  private readonly openDraft: OpenDraft;
  private readonly computeRevision: ComputeRevision;
  private readonly saveRevision: SaveRevision;
  private readonly finishAdjustment = new FinishAdjustment();
  private readonly awaitAllOutcomes = new AwaitAllOutcomes();

  public constructor(services: BudgetServices) {
    this.checkAdjustment = new CheckAdjustment(services);
    this.openDraft = new OpenDraft(services);
    this.computeRevision = new ComputeRevision(services);
    this.saveRevision = new SaveRevision(services);
  }

  public getFlowType(): string {
    return "BudgetRevisionRoundFlow";
  }

  public getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkAdjustment,
      this.enterSection,
      this.openDraft,
      this.computeRevision,
      this.saveRevision,
      this.finishAdjustment,
      this.awaitAllOutcomes,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundStatus, roundReport], channels: [sectionToken, adjustmentOutcomes] };
  }

  @rpc({ name: "GetDexSummary", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexSummary(_context: Context): RPCResult<Record<string, unknown>> {
    return { output: {} };
  }

  // dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
  // dex:field attribute-key:round-report value-type:string editable:false description:"Report of every department's outcome"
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

export { roundStatus, roundReport };
