import {
  Attribute,
  Channel,
  StepList,
  Timer,
  Wait,
  declareRPCMethod,
  goTo,
  gracefulComplete,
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

import type { PayrollService } from "./payroll.js";

// ---------------------------------------------------------------- model

/** Claims up to and including this amount are approved automatically. */
export const AUTO_APPROVAL_LIMIT_USD = 500;
/** The manager has this long to decide before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;
export const MANAGER_DEADLINE_TIMER_ID = "manager-deadline";

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type ClaimStatus =
  | "AWAITING_MANAGER"
  | "AWAITING_FINANCE_DIRECTOR"
  | "APPROVED"
  | "REJECTED"
  | "PAID";

export type DecisionSource = "automatic" | "manager" | "finance_director";
export type Decider = "manager" | "finance_director" | "none";

export interface ClaimDecision {
  readonly source: DecisionSource;
  readonly decidedBy: string;
  readonly approved: boolean;
  readonly comment?: string;
}

export interface DecisionRequest {
  readonly actorId: string;
  readonly approved: boolean;
  readonly comment?: string;
}

export interface DecisionOutcome {
  readonly accepted: boolean;
  /** Why the decision did not count. Present only when `accepted` is false. */
  readonly reason?: string;
}

export const expenseClaimCodec = jsonCodec<ExpenseClaim>({
  typeName: "ExpenseClaim",
  decode: (value) => {
    const c = value as Partial<ExpenseClaim>;
    if (
      typeof c.claimNumber !== "string" || c.claimNumber === "" ||
      typeof c.employee !== "string" || c.employee === "" ||
      typeof c.manager !== "string" || c.manager === "" ||
      typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0 ||
      typeof c.description !== "string"
    ) {
      throw new TypeError("invalid ExpenseClaim");
    }
    return {
      claimNumber: c.claimNumber,
      employee: c.employee,
      manager: c.manager,
      amountUsd: c.amountUsd,
      description: c.description,
    };
  },
});

const claimDecisionCodec = jsonCodec<ClaimDecision>({ typeName: "ClaimDecision" });
const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const r = value as Partial<DecisionRequest>;
    if (typeof r.actorId !== "string" || r.actorId === "" || typeof r.approved !== "boolean") {
      throw new TypeError("invalid DecisionRequest");
    }
    if (r.comment !== undefined && typeof r.comment !== "string") {
      throw new TypeError("invalid DecisionRequest comment");
    }
    return { actorId: r.actorId, approved: r.approved, comment: r.comment };
  },
});
const decisionOutcomeCodec = jsonCodec<DecisionOutcome>({ typeName: "DecisionOutcome" });

// Durable state. The Flow owns every value here.
export const claimAttribute = new Attribute("claim", expenseClaimCodec);
export const statusAttribute = new Attribute("status", stringCodec);
export const deciderAttribute = new Attribute("decider", stringCodec);
/** The single decision that counts. Written once, under lock, by the accepting RPC. */
export const decisionAttribute = new Attribute("decision", claimDecisionCodec);
export const paymentNumberAttribute = new Attribute("payment-number", stringCodec);

const managerDecisions = new Channel("manager-decisions", claimDecisionCodec);
const financeDirectorDecisions = new Channel("finance-director-decisions", claimDecisionCodec);

// ---------------------------------------------------------------- steps

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Store the claim and approve it automatically when it is within the limit, otherwise ask the manager."
class EvaluateClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;

  public getStepType(): string {
    return "EvaluateClaim";
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    claimAttribute.set(context, claim);
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      statusAttribute.set(context, "APPROVED");
      deciderAttribute.set(context, "none");
      decisionAttribute.set(context, { source: "automatic", decidedBy: "system", approved: true });
      return goTo(PayClaim, claim);
    }
    statusAttribute.set(context, "AWAITING_MANAGER");
    deciderAttribute.set(context, "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager's decision for up to three days, then escalate to the finance director."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;

  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    // Serialises with the decision RPC so an accepted manager decision is never lost to the deadline.
    return { executeLockAttributes: [statusAttribute.lock(), decisionAttribute.lock()] };
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(
      managerDecisions.forOne(),
      Timer.byDuration(MANAGER_DEADLINE_MS, MANAGER_DEADLINE_TIMER_ID),
    );
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const decided = decisionAttribute.get(context);
    if (decided !== undefined) {
      // The RPC accepted this decision and told its caller so; it counts even if the Timer is ready too.
      deciderAttribute.set(context, "none");
      if (decided.approved) {
        statusAttribute.set(context, "APPROVED");
        return goTo(PayClaim, claim);
      }
      statusAttribute.set(context, "REJECTED");
      return gracefulComplete("REJECTED");
    }
    // No decision was accepted, so the deadline fired.
    statusAttribute.set(context, "AWAITING_FINANCE_DIRECTOR");
    deciderAttribute.set(context, "finance_director");
    return goTo(AwaitFinanceDirectorDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;

  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.until(financeDirectorDecisions.forOne());
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const decided = decisionAttribute.get(context);
    deciderAttribute.set(context, "none");
    if (decided?.approved === true) {
      statusAttribute.set(context, "APPROVED");
      return goTo(PayClaim, claim);
    }
    statusAttribute.set(context, "REJECTED");
    return gracefulComplete("REJECTED");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll under a fixed reference so retries never pay twice."
class PayClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = expenseClaimCodec;

  public constructor(private readonly payroll: PayrollService) {}

  public getStepType(): string {
    return "PayClaim";
  }

  public getStepOptions(): StepOptions {
    return {
      // One attempt is bounded; payroll may time out after it already paid, or be down for hours.
      // Every retry reuses the same reference, so the payment happens exactly once.
      executeMethodTimeoutMs: 60_000,
      executeRetry: {
        initialIntervalMs: 5_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 5 * 60_000,
        totalDurationMs: 14 * 24 * 60 * 60_000,
      },
    };
  }

  public async execute(context: AsyncContext, claim: ExpenseClaim): Promise<StepDecision> {
    const result = await this.payroll.reimburse(
      {
        // Stable across retries, restarts, and Workers.
        reference: `reimbursement-${context.flowId}`,
        employee: claim.employee,
        amountUsd: claim.amountUsd,
      },
      context.cancellationSignal,
    );
    paymentNumberAttribute.set(context, result.paymentNumber);
    statusAttribute.set(context, "PAID");
    return gracefulComplete(result.paymentNumber);
  }
}

// ---------------------------------------------------------------- flow

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly evaluateClaim = new EvaluateClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;

  public constructor(payroll: PayrollService) {
    this.payClaim = new PayClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<ExpenseClaim> {
    return StepList.startStep(this.evaluateClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.payClaim,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttribute, statusAttribute, deciderAttribute, decisionAttribute, paymentNumberAttribute],
      channels: [managerDecisions, financeDirectorDecisions],
    };
  }

  public submitManagerDecision(context: Context, request: DecisionRequest): RPCResult<DecisionOutcome> {
    return { output: recordDecision(context, "manager", request, managerDecisions) };
  }

  public submitFinanceDirectorDecision(context: Context, request: DecisionRequest): RPCResult<DecisionOutcome> {
    return { output: recordDecision(context, "finance_director", request, financeDirectorDecisions) };
  }
}

/**
 * Accepts a decision only when the claim currently waits for that role and no decision has counted yet.
 * Runs under the status and decision locks, so of two simultaneous decisions exactly one is accepted.
 */
function recordDecision(
  context: Context,
  role: "manager" | "finance_director",
  request: DecisionRequest,
  channel: Channel<ClaimDecision>,
): DecisionOutcome {
  if (decisionAttribute.get(context) !== undefined) {
    return { accepted: false, reason: "Another decision was already accepted for this claim." };
  }
  const expected = role === "manager" ? "AWAITING_MANAGER" : "AWAITING_FINANCE_DIRECTOR";
  if (statusAttribute.get(context) !== expected) {
    return {
      accepted: false,
      reason: role === "manager"
        ? "The claim is not waiting for a manager decision; only the finance director's decision counts now."
        : "The claim is not waiting for a finance director decision.",
    };
  }
  const claim = claimAttribute.get(context);
  if (role === "manager" && claim?.manager !== request.actorId) {
    return { accepted: false, reason: "Only the employee's manager can make the manager decision." };
  }
  const decision: ClaimDecision = {
    source: role,
    decidedBy: request.actorId,
    approved: request.approved,
    comment: request.comment,
  };
  decisionAttribute.set(context, decision);
  channel.publish(context, decision);
  return { accepted: true };
}

const decisionRpcOptions = {
  inputCodec: decisionRequestCodec,
  outputCodec: decisionOutcomeCodec,
  lockAttributes: [statusAttribute.lock(), decisionAttribute.lock()],
};
declareRPCMethod(ExpenseClaimFlow, "submitManagerDecision", decisionRpcOptions);
declareRPCMethod(ExpenseClaimFlow, "submitFinanceDirectorDecision", decisionRpcOptions);

