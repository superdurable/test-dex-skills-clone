import {
  Attribute, Channel, ExecuteFailure, StepList, StepRef, StepMovement, voidCodec, Wait,
  deadEnd, goTo, goToMany, gracefulComplete, jsonCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { Adjustment, Outcome, RoundInput, RoundReport, RoundState } from "./model.js";
import type { ApprovalService, SpreadsheetService } from "./services.js";

const HOUR_MS = 60 * 60_000;

// ---- codecs and schema ----------------------------------------------------
const object = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (value) => value as T });

const roundInputCodec = object<RoundInput>("RoundInput");
const adjustmentCodec = object<Adjustment>("Adjustment");

interface ApprovalResult { readonly adjustment: Adjustment; readonly approved: boolean; readonly detail: string }
interface Applying { readonly adjustment: Adjustment; readonly startedAt: string }
interface Drafted extends Applying { readonly draftId: string }
interface Computed extends Drafted { readonly revisedBalanceCents: number }
interface Finished { readonly outcome: Outcome }

const approvalResultCodec = object<ApprovalResult>("ApprovalResult");
const applyingCodec = object<Applying>("Applying");
const draftedCodec = object<Drafted>("Drafted");
const computedCodec = object<Computed>("Computed");
const finishedCodec = object<Finished>("Finished");
const roundStateCodec = object<RoundState>("RoundState");
const roundReportCodec = object<RoundReport>("RoundReport");

/** Approved or rejected adjustments queue here; one Coordinator consumes them one at a time. */
const approvalResults = new Channel("approval-results", approvalResultCodec);
export const roundState = new Attribute("round-state", roundStateCodec);
export const roundReport = new Attribute("round-report", roundReportCodec);

const now = (): string => new Date().toISOString();

// ---- shared bookkeeping (always run by the single serialized chain) -------
function recordOutcome(context: Context, outcome: Outcome): StepDecision {
  const state = roundState.get(context)!;
  // Replace, never duplicate: a retried recording stays idempotent.
  const outcomes = [...state.outcomes.filter((o) => o.departmentId !== outcome.departmentId), outcome];
  roundState.set(context, { ...state, outcomes });
  return outcomes.length >= state.departments.length ? goTo(BuildReport, undefined) : goTo(Coordinator, undefined);
}

// ---- steps ----------------------------------------------------------------
class StartRound implements Step<RoundInput> {
  public readonly inputCodec = roundInputCodec;
  public getStepType(): string { return "StartRound"; }
  public execute(context: Context, input: RoundInput): StepDecision {
    roundState.set(context, { roundId: input.roundId, departments: input.adjustments.map((a) => a.departmentId), outcomes: [] });
    if (input.adjustments.length === 0) {
      return goTo(BuildReport, undefined);
    }
    // All approval checks run in parallel; one Coordinator serializes the applying.
    return goToMany(
      ...input.adjustments.map((adjustment) => StepMovement.of(CheckApproval, adjustment)),
      StepMovement.of(Coordinator, undefined),
    );
  }
}

class CheckApproval implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public constructor(private readonly approvals: ApprovalService) {}
  public getStepType(): string { return "CheckApproval"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 12 * HOUR_MS, // approvals can take hours
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordApprovalFailure),
    };
  }
  public async execute(context: AsyncContext, adjustment: Adjustment): Promise<StepDecision> {
    const { approved } = await this.approvals.checkAdjustment(adjustment, `${context.flowId}:${adjustment.departmentId}:approval`, context.cancellationSignal);
    approvalResults.publish(context, { adjustment, approved, detail: approved ? "approved" : "approval rejected" });
    return deadEnd();
  }
}

class RecordApprovalFailure implements Step<Adjustment> {
  public readonly inputCodec = adjustmentCodec;
  public getStepType(): string { return "RecordApprovalFailure"; }
  public execute(context: Context, adjustment: Adjustment): StepDecision {
    approvalResults.publish(context, { adjustment, approved: false, detail: `approval check failed: ${context.recoveryError?.detail ?? "unknown"}` });
    return deadEnd();
  }
}

/** Takes the next checked adjustment. Exactly one adjustment is ever between open and save. */
class Coordinator implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "Coordinator"; }
  public waitFor(_context: Context): Wait {
    return Wait.until(approvalResults.forOne());
  }
  public execute(context: Context): StepDecision {
    const [next] = approvalResults.results(context);
    if (!next.approved) {
      return recordOutcome(context, { departmentId: next.adjustment.departmentId, status: "failed", detail: next.detail, startedAt: null, finishedAt: now() });
    }
    return goTo(OpenDraft, { adjustment: next.adjustment, startedAt: now() });
  }
}

const STAGE_OPTIONS = { executeRetry: { maximumAttempts: 2 } } as const;

class OpenDraft implements Step<Applying> {
  public readonly inputCodec = applyingCodec;
  public constructor(private readonly sheets: SpreadsheetService) {}
  public getStepType(): string { return "OpenDraft"; }
  public getStepOptions(): StepOptions {
    return { ...STAGE_OPTIONS, executeMethodTimeoutMs: 5 * 60_000, executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordOpenDraftFailure")) };
  }
  public async execute(context: AsyncContext, input: Applying): Promise<StepDecision> {
    const { draftId } = await this.sheets.openDraft(input.adjustment, `${context.flowId}:${input.adjustment.departmentId}:open`, context.cancellationSignal);
    return goTo(ComputeFigures, { ...input, draftId });
  }
}

class ComputeFigures implements Step<Drafted> {
  public readonly inputCodec = draftedCodec;
  public constructor(private readonly sheets: SpreadsheetService) {}
  public getStepType(): string { return "ComputeFigures"; }
  public getStepOptions(): StepOptions {
    return { ...STAGE_OPTIONS, executeMethodTimeoutMs: 30 * 60_000, executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordComputeFailure")) };
  }
  public async execute(context: AsyncContext, input: Drafted): Promise<StepDecision> {
    const result = await this.sheets.computeFigures(input.draftId, input.adjustment, `${context.flowId}:${input.adjustment.departmentId}:compute`, context.cancellationSignal);
    if (result.obsolete) {
      return goTo(RecordOutcome, { outcome: { departmentId: input.adjustment.departmentId, status: "withdrawn", detail: "adjustment reported obsolete while computing; nothing saved", startedAt: input.startedAt, finishedAt: "" } });
    }
    return goTo(SaveSheet, { ...input, revisedBalanceCents: result.revisedBalanceCents });
  }
}

// Separate Step: a failed save retries without computing again.
class SaveSheet implements Step<Computed> {
  public readonly inputCodec = computedCodec;
  public constructor(private readonly sheets: SpreadsheetService) {}
  public getStepType(): string { return "SaveSheet"; }
  public getStepOptions(): StepOptions {
    return { ...STAGE_OPTIONS, executeMethodTimeoutMs: 5 * 60_000, executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordSaveFailure")) };
  }
  public async execute(context: AsyncContext, input: Computed): Promise<StepDecision> {
    const { sheetVersion } = await this.sheets.saveSheet(input.draftId, input.adjustment, input.revisedBalanceCents, `${context.flowId}:${input.adjustment.departmentId}:save`, context.cancellationSignal);
    return goTo(RecordOutcome, { outcome: { departmentId: input.adjustment.departmentId, status: "saved", detail: `saved as ${sheetVersion}`, startedAt: input.startedAt, finishedAt: "" } });
  }
}

/** One class, three instances (distinct step types), one per stage. Input is any stage's input. */
class RecordStageFailure implements Step<Applying> {
  public readonly inputCodec = applyingCodec;
  public constructor(private readonly stage: string) {}
  public getStepType(): string { return `Record${this.stage}Failure`; }
  public execute(context: Context, input: Applying): StepDecision {
    return goTo(RecordOutcome, {
      outcome: {
        departmentId: input.adjustment.departmentId, status: "failed", startedAt: input.startedAt, finishedAt: "",
        detail: `${this.stage} failed after 2 attempts: ${context.recoveryError?.detail ?? "unknown"}`,
      },
    });
  }
}

class RecordOutcome implements Step<Finished> {
  public readonly inputCodec = finishedCodec;
  public getStepType(): string { return "RecordOutcome"; }
  public execute(context: Context, input: Finished): StepDecision {
    const existing = roundState.get(context)!.outcomes.find((o) => o.departmentId === input.outcome.departmentId);
    return recordOutcome(context, { ...input.outcome, finishedAt: existing?.finishedAt ?? now() });
  }
}

class BuildReport implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "BuildReport"; }
  public execute(context: Context): StepDecision {
    const state = roundState.get(context)!;
    const lines = [`Budget revision round ${state.roundId}`, `Departments: ${state.departments.length}`, ""];
    for (const department of state.departments) {
      const o = state.outcomes.find((x) => x.departmentId === department)!;
      lines.push(`${department}: ${o.status.toUpperCase()} | started ${o.startedAt ?? "never started"} | finished ${o.finishedAt} | ${o.detail}`);
    }
    const ordered = state.departments.map((d) => state.outcomes.find((x) => x.departmentId === d)!);
    const report: RoundReport = { roundId: state.roundId, text: lines.join("\n"), outcomes: ordered };
    roundReport.set(context, report);
    return gracefulComplete(report);
  }
}

// ---- flow -----------------------------------------------------------------
export class BudgetRevisionRoundFlow implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval: CheckApproval;
  private readonly recordApprovalFailure = new RecordApprovalFailure();
  private readonly coordinator = new Coordinator();
  private readonly openDraft: OpenDraft;
  private readonly computeFigures: ComputeFigures;
  private readonly saveSheet: SaveSheet;
  private readonly failures = ["OpenDraft", "Compute", "Save"].map((stage) => new RecordStageFailure(stage));
  private readonly recordOutcome = new RecordOutcome();
  private readonly buildReport = new BuildReport();

  public constructor(approvals: ApprovalService, sheets: SpreadsheetService) {
    this.checkApproval = new CheckApproval(approvals);
    this.openDraft = new OpenDraft(sheets);
    this.computeFigures = new ComputeFigures(sheets);
    this.saveSheet = new SaveSheet(sheets);
  }

  public getFlowType(): string { return "BudgetRevisionRoundFlow"; }

  public getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval, this.recordApprovalFailure, this.coordinator, this.openDraft, this.computeFigures,
      this.saveSheet, ...this.failures, this.recordOutcome, this.buildReport,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundState, roundReport], channels: [approvalResults] };
  }
}
