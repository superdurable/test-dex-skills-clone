import { createHash } from "node:crypto";
import {
  Attribute, deadEnd, declareRPCMethod, ExecuteFailure, goTo, InitialAttribute, jsonCodec,
  StepList, StepMovement, Timer, Wait, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { Payroll } from "./payroll.js";

export interface Claim {
  claimNumber: string;
  employee: string;
  manager: string;
  amountUsd: number;
  description: string;
}

export type DecisionRole = "manager" | "financeDirector";

export interface Decision {
  role: DecisionRole;
  actor: string;
  outcome: "approve" | "reject";
  comment?: string;
}

export type DecisionResult =
  | { accepted: true }
  | { accepted: false; reason: "wrong_approver" | "already_decided" };

type Approval = { source: "automatic" } | { source: DecisionRole; actor: string; comment?: string };

type ClaimState =
  | { status: "awaiting_manager" }
  | { status: "awaiting_finance_director" }
  | { status: "approved"; decision: Approval }
  | { status: "rejected"; decision: Exclude<Approval, { source: "automatic" }> }
  | { status: "paid"; decision: Approval; paymentNumber: string };

interface SubmittedClaim extends Claim {
  submittedAt: string;
  managerDeadline: string;
  financeDirector: string;
}

const managerWindowMs = 3 * 24 * 60 * 60 * 1000;
export const submittedClaim = new Attribute("submitted-claim", jsonCodec<SubmittedClaim>());
export const claimState = new Attribute("claim-state", jsonCodec<ClaimState>());

export function claimFlowId(claimNumber: string): string {
  const digest = createHash("sha256").update(claimNumber).digest("hex");
  return `expense-claim-${digest}`;
}

export function initialClaimAttributes(claim: Claim, financeDirector: string) {
  const now = Date.now();
  const initialState: ClaimState = claim.amountUsd <= 500
    ? { status: "approved", decision: { source: "automatic" } }
    : { status: "awaiting_manager" };
  return [
    InitialAttribute.of(submittedClaim, {
      ...claim, financeDirector,
      submittedAt: new Date(now).toISOString(),
      managerDeadline: new Date(now + managerWindowMs).toISOString(),
    }),
    InitialAttribute.of(claimState, initialState),
  ];
}

export function effectiveClaimState(claim: SubmittedClaim, state: ClaimState): ClaimState {
  if (state.status === "awaiting_manager" && Date.now() >= Date.parse(claim.managerDeadline)) {
    return { status: "awaiting_finance_director" };
  }
  return state;
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Send automatically approved claims to payroll or wait for the manager deadline."
class ManagerDeadline implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "ManagerDeadline"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimState.lock()] };
  }

  waitFor(context: Context): Wait {
    if (claimState.get(context).status !== "awaiting_manager") return Wait.skipImmediately();
    const deadline = Date.parse(submittedClaim.get(context).managerDeadline);
    const remainingSeconds = Math.ceil(Math.max(0, deadline - Date.now()) / 1000);
    return Wait.until(Timer.byDuration(remainingSeconds * 1000, "manager-deadline"));
  }

  execute(context: Context, _input: void): StepDecision {
    const state = claimState.get(context);
    if (state.status === "approved" && state.decision.source === "automatic") {
      return goTo(ReimburseClaim, undefined);
    }
    if (state.status === "awaiting_manager" && context.hasTimerFired()) {
      claimState.set(context, { status: "awaiting_finance_director" });
    }
    return deadEnd();
  }
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Use the claim's stable payroll reference and record the confirmed payment number."
class ReimburseClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly payroll: Payroll) {}

  getStepType(): string { return "ReimburseClaim"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(ReimbursementBackoff),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const state = claimState.get(context);
    if (state.status !== "approved") return deadEnd();

    const claim = submittedClaim.get(context);
    const paymentNumber = await this.payroll.pay(claim, claimFlowId(claim.claimNumber), context.cancellationSignal);
    claimState.set(context, { status: "paid", decision: state.decision, paymentNumber });
    return deadEnd();
  }
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Pause durably after a prolonged payroll outage and start another retry cycle."
class ReimbursementBackoff implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "ReimbursementBackoff"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(120_000, "payroll-backoff"));
  }

  execute(): StepDecision {
    return goTo(ReimburseClaim, undefined);
  }
}

export class ExpenseClaimFlow implements Flow<void> {
  private readonly deadline = new ManagerDeadline();
  private readonly reimburse: ReimburseClaim;
  private readonly backoff = new ReimbursementBackoff();

  constructor(payroll: Payroll) {
    this.reimburse = new ReimburseClaim(payroll);
  }

  getFlowType(): string { return "ExpenseClaim"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.deadline).otherSteps(this.reimburse, this.backoff);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [submittedClaim, claimState] };
  }

  decide(context: Context, input: Decision): RPCResult<DecisionResult> {
    const claim = submittedClaim.get(context);
    const state = effectiveClaimState(claim, claimState.get(context));
    if (state.status !== "awaiting_manager" && state.status !== "awaiting_finance_director") {
      return { output: { accepted: false, reason: "already_decided" } };
    }

    const requiredRole = state.status === "awaiting_manager" ? "manager" : "financeDirector";
    const requiredActor = requiredRole === "manager" ? claim.manager : claim.financeDirector;
    if (input.role !== requiredRole || input.actor !== requiredActor) {
      return { output: { accepted: false, reason: "wrong_approver" } };
    }

    const decision = { source: input.role, actor: input.actor, comment: input.comment };
    if (input.outcome === "reject") {
      claimState.set(context, { status: "rejected", decision });
      return { output: { accepted: true }, cancelingSteps: [ManagerDeadline] };
    }

    if (input.outcome !== "approve") throw new TypeError("Invalid decision outcome");
    claimState.set(context, { status: "approved", decision });
    return {
      output: { accepted: true },
      cancelingSteps: [ManagerDeadline],
      nextSteps: [StepMovement.of(ReimburseClaim, undefined)],
    };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decide", { lockAttributes: [claimState.lock()] });
