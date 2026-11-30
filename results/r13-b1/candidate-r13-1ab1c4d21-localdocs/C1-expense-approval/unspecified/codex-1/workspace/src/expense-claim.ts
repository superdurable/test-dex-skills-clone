import {
  Attribute,
  Channel,
  ExecuteFailure,
  InitialAttribute,
  StepList,
  Timer,
  Wait,
  booleanCodec,
  goTo,
  deadEnd,
  jsonCodec,
  rpc,
  voidCodec,
} from "@superdurable/dex";
import type {
  AsyncContext,
  Context,
  Flow,
  PersistenceSchema,
  RPCResult,
  Step,
  StepDecision,
  StepOptions,
} from "@superdurable/dex";
import {
  decisionRole,
  type Claim,
  type ClaimState,
  type Decision,
  type RecordedDecision,
} from "./claim.js";
import type { Payroll } from "./payroll.js";

const managerWindowMs = 72 * 60 * 60 * 1000;
const claimState = new Attribute("claim", jsonCodec<ClaimState>());
const decisionSignal = new Channel("decision-recorded", booleanCodec);

export interface DecisionCommand extends Decision {
  operation_id: string;
}

export type DecisionReply =
  | { accepted: true }
  | { accepted: false; reason: "already_decided" | "wrong_stage" | "wrong_manager" | "claim_closed" };

export function recordedDecisionReply(state: ClaimState, operationId: string): DecisionReply {
  if (!("decision" in state)) return { accepted: false, reason: "claim_closed" };
  return state.decision?.operation_id === operationId
    ? { accepted: true }
    : { accepted: false, reason: "already_decided" };
}

export function initialClaimAttribute(claim: Claim) {
  const now = Date.now();
  const submitted_at = new Date(now).toISOString();
  const state: ClaimState = claim.amount_usd <= 500
    ? { ...claim, submitted_at, manager_deadline: null, status: "approved", decision: null }
    : {
      ...claim,
      submitted_at,
      manager_deadline: new Date(now + managerWindowMs).toISOString(),
      status: "pending_manager",
    };
  return InitialAttribute.of(claimState, state);
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Route the submitted claim by amount."
class RouteClaim implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "RouteClaim"; }

  public execute(context: Context, _input: void): StepDecision {
    if (claimState.get(context).amount_usd <= 500) return goTo(ReimburseClaim, undefined);
    return goTo(AwaitManager, undefined);
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for a recorded decision or escalate when the manager window ends."
class AwaitManager implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitManager"; }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimState.lock()] };
  }

  public waitFor(context: Context): Wait {
    const deadline = claimState.get(context).manager_deadline;
    if (deadline === null) throw new Error("Manager deadline is missing");
    const secondsLeft = Math.max(0, Math.ceil((Date.parse(deadline) - Date.now()) / 1000));
    return Wait.anyOf(
      decisionSignal.forOne(),
      Timer.byDuration(secondsLeft * 1000, "manager-deadline"),
    );
  }

  public execute(context: Context, _input: void): StepDecision {
    const state = claimState.get(context);
    if (state.status === "approved") return goTo(ReimburseClaim, undefined);
    if (state.status === "rejected") return deadEnd();
    claimState.set(context, { ...state, status: "pending_finance_director" });
    return goTo(AwaitFinanceDirector, undefined);
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirector implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitFinanceDirector"; }

  public waitFor(): Wait {
    return Wait.until(decisionSignal.forOne());
  }

  public execute(context: Context, _input: void): StepDecision {
    if (claimState.get(context).status === "approved") return goTo(ReimburseClaim, undefined);
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Reimburse the approved claim and record the payroll receipt."
class ReimburseClaim implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "ReimburseClaim"; }

  public constructor(private readonly payroll: Payroll) {}

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: {
        initialIntervalMs: 1000,
        maximumIntervalMs: 60_000,
        totalDurationMs: 4 * 60 * 60 * 1000,
      },
      executeFailure: ExecuteFailure.proceedTo(AwaitPayrollRetry),
    };
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    const state = claimState.get(context);
    if (state.status !== "approved") throw new Error("Payroll requires an approved claim");
    const payment_number = await this.payroll.pay(state, context.cancellationSignal);
    claimState.set(context, { ...state, status: "paid", payment_number });
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Pause durably before starting another payroll retry window."
class AwaitPayrollRetry implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitPayrollRetry"; }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000, "payroll-retry"));
  }

  public execute(): StepDecision {
    return goTo(ReimburseClaim, undefined);
  }
}

export class ExpenseClaimFlow implements Flow<void> {
  private readonly routeClaim = new RouteClaim();
  private readonly awaitManager = new AwaitManager();
  private readonly awaitFinanceDirector = new AwaitFinanceDirector();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly awaitPayrollRetry = new AwaitPayrollRetry();

  public constructor(payroll: Payroll) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string { return "ExpenseClaimFlow"; }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.awaitManager,
      this.awaitFinanceDirector,
      this.reimburseClaim,
      this.awaitPayrollRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimState], channels: [decisionSignal] };
  }

  @rpc({
    inputCodec: jsonCodec<DecisionCommand>(),
    outputCodec: jsonCodec<DecisionReply>(),
    lockAttributes: [claimState.lock()],
  })
  public decide(context: Context, command: DecisionCommand): RPCResult<DecisionReply> {
    const state = claimState.get(context);
    const now = Date.now();
    const role = decisionRole(state, now);
    if (role === null) {
      return { output: recordedDecisionReply(state, command.operation_id) };
    }
    if (command.role !== role) return { output: { accepted: false, reason: "wrong_stage" } };
    if (role === "manager" && command.actor !== state.manager) {
      return { output: { accepted: false, reason: "wrong_manager" } };
    }

    const decision: RecordedDecision = { ...command, decided_at: new Date(now).toISOString() };
    const status = command.outcome === "approve" ? "approved" : "rejected";
    claimState.set(context, { ...state, status, decision });
    decisionSignal.publish(context, true);
    return { output: { accepted: true } };
  }
}

export { claimState };
