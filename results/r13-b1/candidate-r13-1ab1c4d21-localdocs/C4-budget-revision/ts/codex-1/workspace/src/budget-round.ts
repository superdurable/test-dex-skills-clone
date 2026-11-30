import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Wait, deadEnd,
  goTo, goToMany, gracefulComplete, jsonCodec,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import {
  roundInputCodec, roundStateCodec, type Adjustment, type DepartmentProgress,
  type Outcome, type RoundState,
} from "./model.js";
import { BudgetServices, stageTimeoutMs } from "./services.js";

export interface RoundInput {
  readonly adjustments: readonly {
    readonly department: string;
    readonly amount_usd: number;
  }[];
}

type ApprovalDecision =
  | { readonly status: "passed"; readonly adjustment: Adjustment }
  | { readonly status: "failed"; readonly department: string };

interface FinishedAdjustment {
  readonly department: string;
  readonly outcome: Outcome;
  readonly finishedAt?: string;
  readonly failedStage?: DepartmentProgress["failedStage"];
}

const approvalDecisions = new Channel("approval-decisions", jsonCodec<ApprovalDecision>());
export const roundState = new Attribute("round-state", roundStateCodec);

function stateFor(context: Context): RoundState {
  const state = roundState.get(context);
  if (!state) throw new Error("Round state is missing");
  return state;
}

function updateDepartment(context: Context, progress: DepartmentProgress): RoundState {
  const previous = stateFor(context);
  const departments = previous.departments.map((row) =>
    row.department === progress.department ? progress : row);
  const status = departments.every((row) => row.status !== "pending" && row.status !== "applying")
    ? "completed"
    : "running";
  const state: RoundState = { status, departments };
  roundState.set(context, state);
  return state;
}

function progressFor(context: Context, department: string): DepartmentProgress {
  const row = stateFor(context).departments.find((entry) => entry.department === department);
  if (!row) throw new Error("Department is missing from round state");
  return row;
}

function attempts(timeoutMs: number): StepOptions {
  return {
    executeMethodTimeoutMs: timeoutMs,
    heartbeatTimeoutMs: timeoutMs,
    executeRetry: { maximumAttempts: 2, totalDurationMs: 2 * timeoutMs + 60_000 },
  };
}

// dex:group group-id:approvals group-label:"Department approvals"
// dex:explanation text:"Start an approval check for every department and start one spreadsheet consumer."
class StartRound implements Step<RoundInput> {
  readonly inputCodec = roundInputCodec;

  getStepType(): string { return "StartRound"; }

  execute(context: Context, input: RoundInput): StepDecision {
    const departments: DepartmentProgress[] = input.adjustments.map(({ department }) => ({
      department, status: "pending", startedAt: null, finishedAt: null,
    }));
    if (departments.length === 0) {
      const report: RoundState = { status: "completed", departments };
      roundState.set(context, report);
      return gracefulComplete(report);
    }
    roundState.set(context, { status: "running", departments });
    return goToMany(
      StepMovement.of(TakeApprovalDecision, undefined),
      ...input.adjustments.map((adjustment) => StepMovement.of(CheckApproval, adjustment)),
    );
  }
}

// dex:group group-id:approvals group-label:"Department approvals"
// dex:explanation text:"Check one adjustment and queue it as soon as approval passes."
class CheckApproval implements Step<Adjustment> {
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "CheckApproval"; }

  getStepOptions(): StepOptions {
    return {
      ...attempts(stageTimeoutMs.approval),
      executeFailure: ExecuteFailure.proceedTo(ApprovalFailed),
    };
  }

  async execute(context: Context, adjustment: Adjustment): Promise<StepDecision> {
    await this.services.check(context, adjustment);
    approvalDecisions.publish(context, { status: "passed", adjustment });
    return deadEnd();
  }
}

// dex:group group-id:approvals group-label:"Department approvals"
// dex:explanation text:"Send an exhausted approval check to the consumer for reporting."
class ApprovalFailed implements Step<Adjustment> {
  getStepType(): string { return "ApprovalFailed"; }

  execute(context: Context, adjustment: Adjustment): StepDecision {
    approvalDecisions.publish(context, { status: "failed", department: adjustment.department });
    return deadEnd();
  }
}

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Take one decision after the preceding adjustment reaches a terminal outcome."
class TakeApprovalDecision implements Step<void> {
  getStepType(): string { return "TakeApprovalDecision"; }

  waitFor(): Wait {
    return Wait.until(approvalDecisions.forOne());
  }

  execute(context: Context): StepDecision {
    const [decision] = approvalDecisions.results(context);
    if (!decision) throw new Error("Approval decision is missing");
    if (decision.status === "failed") {
      return goTo(FinishAdjustment, {
        department: decision.department, outcome: "failed", failedStage: "approval",
      });
    }
    updateDepartment(context, {
      department: decision.adjustment.department,
      status: "applying",
      stage: "open",
      startedAt: context.firstAttemptAt.toISOString(),
      finishedAt: null,
    });
    return goTo(OpenDraft, decision.adjustment);
  }
}

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Open the draft against the latest saved budget."
class OpenDraft implements Step<Adjustment> {
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "OpenDraft"; }

  getStepOptions(): StepOptions {
    return {
      ...attempts(stageTimeoutMs.open),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: Context, adjustment: Adjustment): Promise<StepDecision> {
    await this.services.open(context, adjustment);
    const department = adjustment.department;
    updateDepartment(context, { ...progressFor(context, department), stage: "compute" });
    return goTo(ComputeFigures, { department });
  }
}

type Draft = Pick<Adjustment, "department">;

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Compute the figures and finish as withdrawn if the service reports obsolescence."
class ComputeFigures implements Step<Draft> {
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "ComputeFigures"; }

  getStepOptions(): StepOptions {
    return {
      ...attempts(stageTimeoutMs.compute),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: Context, draft: Draft): Promise<StepDecision> {
    const result = await this.services.compute(context, draft.department);
    if (result === "obsolete") {
      return goTo(FinishAdjustment, { department: draft.department, outcome: "withdrawn" });
    }
    updateDepartment(context, { ...progressFor(context, draft.department), stage: "save" });
    return goTo(SaveSheet, draft);
  }
}

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Save the computed draft with a retry budget independent of computation."
class SaveSheet implements Step<Draft> {
  constructor(private readonly services: BudgetServices) {}

  getStepType(): string { return "SaveSheet"; }

  getStepOptions(): StepOptions {
    return {
      ...attempts(stageTimeoutMs.save),
      executeFailure: ExecuteFailure.proceedTo(ApplicationFailed),
    };
  }

  async execute(context: Context, draft: Draft): Promise<StepDecision> {
    await this.services.save(context, draft.department);
    return goTo(FinishAdjustment, { department: draft.department, outcome: "saved" });
  }
}

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Finish the adjustment after a spreadsheet stage exhausts its retries."
class ApplicationFailed implements Step<Draft> {
  getStepType(): string { return "ApplicationFailed"; }

  execute(context: Context, draft: Draft): StepDecision {
    const { stage } = progressFor(context, draft.department);
    return goTo(FinishAdjustment, {
      department: draft.department,
      outcome: "failed",
      failedStage: stage,
      finishedAt: context.firstAttemptAt.toISOString(),
    });
  }
}

// dex:group group-id:spreadsheet group-label:"Spreadsheet revision"
// dex:explanation text:"Record one outcome and either take the next decision or publish the final report."
class FinishAdjustment implements Step<FinishedAdjustment> {
  getStepType(): string { return "FinishAdjustment"; }

  execute(context: Context, result: FinishedAdjustment): StepDecision {
    const { startedAt } = progressFor(context, result.department);
    const state = updateDepartment(context, {
      department: result.department,
      status: result.outcome,
      startedAt,
      finishedAt: startedAt === null
        ? null
        : result.finishedAt ?? context.firstAttemptAt.toISOString(),
      ...(result.failedStage === undefined ? {} : { failedStage: result.failedStage }),
    });
    if (state.status === "completed") return gracefulComplete(state);
    return goTo(TakeApprovalDecision, undefined);
  }
}

export class BudgetRound implements Flow<RoundInput> {
  private readonly startRound = new StartRound();
  private readonly checkApproval: CheckApproval;
  private readonly approvalFailed = new ApprovalFailed();
  private readonly takeApprovalDecision = new TakeApprovalDecision();
  private readonly openDraft: OpenDraft;
  private readonly computeFigures: ComputeFigures;
  private readonly saveSheet: SaveSheet;
  private readonly applicationFailed = new ApplicationFailed();
  private readonly finishAdjustment = new FinishAdjustment();

  constructor(services: BudgetServices) {
    this.checkApproval = new CheckApproval(services);
    this.openDraft = new OpenDraft(services);
    this.computeFigures = new ComputeFigures(services);
    this.saveSheet = new SaveSheet(services);
  }

  getFlowType(): string { return "BudgetRound"; }

  getSteps(): StepList<RoundInput> {
    return StepList.startStep(this.startRound).otherSteps(
      this.checkApproval, this.approvalFailed, this.takeApprovalDecision,
      this.openDraft, this.computeFigures, this.saveSheet, this.applicationFailed,
      this.finishAdjustment,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [roundState], channels: [approvalDecisions] };
  }
}
