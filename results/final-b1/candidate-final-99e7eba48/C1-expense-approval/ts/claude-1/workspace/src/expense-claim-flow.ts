import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  Timer,
  Wait,
  declareRPCMethod,
  gracefulComplete,
  goTo,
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
import type { PayrollService } from "./services.js";

/** Claims up to this amount (inclusive) are approved automatically. */
export const AUTO_APPROVAL_LIMIT_USD = 500;
/** How long the manager has before the claim moves to the finance director. */
export const MANAGER_DECISION_WINDOW_MS = 3 * 24 * 60 * 60_000;
const PAYROLL_CALL_TIMEOUT_MS = 20_000;
const PAYROLL_OUTAGE_PAUSE_MS = 15 * 60_000;

export type ClaimStatus =
  | "PENDING_MANAGER"
  | "PENDING_FINANCE_DIRECTOR"
  | "APPROVED"
  | "REJECTED"
  | "PAID";
export type DecisionRole = "MANAGER" | "FINANCE_DIRECTOR";
export type DecidedBy = DecisionRole | "AUTOMATIC";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface ClaimDecision {
  readonly outcome: "APPROVED" | "REJECTED";
  readonly decidedBy: DecidedBy;
  /** Person who decided; absent for automatic approval. */
  readonly actorId?: string;
  readonly comment?: string;
}

export interface DecideClaimInput {
  readonly role: DecisionRole;
  readonly actorId: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export type DecideClaimOutput =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "NOT_AUTHORIZED" | "NOT_THIS_DECIDERS_TURN" | "ALREADY_DECIDED" };

export function claimFlowId(claimNumber: string): string {
  return `expense-claim-${claimNumber}`;
}

export function payrollReferenceFor(claimNumber: string): string {
  return `expense-claim-${claimNumber}`;
}

const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (
      typeof c.claimNumber !== "string" || c.claimNumber === "" ||
      typeof c.employee !== "string" || c.employee === "" ||
      typeof c.manager !== "string" || c.manager === "" ||
      typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0 ||
      typeof c.description !== "string"
    ) {
      throw new TypeError("invalid Claim");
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

const claimDecisionCodec = jsonCodec<ClaimDecision>({
  typeName: "ClaimDecision",
  decode: (value) => value as ClaimDecision,
});

const decideClaimInputCodec = jsonCodec<DecideClaimInput>({
  typeName: "DecideClaimInput",
  decode: (value) => {
    const i = value as Partial<DecideClaimInput>;
    if (
      (i.role !== "MANAGER" && i.role !== "FINANCE_DIRECTOR") ||
      typeof i.actorId !== "string" || i.actorId === "" ||
      typeof i.approve !== "boolean" ||
      (i.comment !== undefined && typeof i.comment !== "string")
    ) {
      throw new TypeError("invalid DecideClaimInput");
    }
    return { role: i.role, actorId: i.actorId, approve: i.approve, comment: i.comment };
  },
});

const decideClaimOutputCodec = jsonCodec<DecideClaimOutput>({
  typeName: "DecideClaimOutput",
  decode: (value) => value as DecideClaimOutput,
});

export const claimDetails = new Attribute("claim-details", claimCodec);
/** Doubles as the lock that serializes every decision against the escalation. */
export const claimStatus = new Attribute("claim-status", stringCodec);
export const claimDecision = new Attribute("claim-decision", claimDecisionCodec);
export const paymentNumber = new Attribute("payment-number", stringCodec);
export const paymentIssue = new Attribute("payment-issue", stringCodec);

// Signals only: the accepted decision itself lives in claimDecision.
const managerDecided = new Channel("manager-decided", stringCodec);
const financeDirectorDecided = new Channel("finance-director-decided", stringCodec);

// dex:group group-id:routing group-label:"Routing"
// dex:explanation text:"Approve claims of 500 USD or less automatically and send larger claims to the manager."
class RouteClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "RouteClaim";
  }

  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimDecision.set(context, { outcome: "APPROVED", decidedBy: "AUTOMATIC" });
      claimStatus.set(context, "APPROVED");
      return goTo(ReimburseClaim, claim);
    }
    claimStatus.set(context, "PENDING_MANAGER");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait up to three days for the manager, then move the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimStatus.lock()] };
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    // The decision Channel is declared first so a decision that is ready together with the Timer wins.
    return Wait.anyOf(managerDecided.forOne(), Timer.byDuration(MANAGER_DECISION_WINDOW_MS, "manager-deadline"));
  }

  public execute(context: Context, claim: Claim): StepDecision {
    // The status lock serializes this with decideExpenseClaim: a manager decision that was
    // accepted before the Timer is honored, and one that arrives afterwards is rejected.
    if (claimStatus.get(context) === "PENDING_MANAGER") {
      claimStatus.set(context, "PENDING_FINANCE_DIRECTOR");
      return goTo(AwaitFinanceDirectorDecision, claim);
    }
    const decision = claimDecision.get(context);
    if (decision?.outcome === "APPROVED") {
      return goTo(ReimburseClaim, claim);
    }
    return gracefulComplete("REJECTED");
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director to approve or reject the claim."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(financeDirectorDecided.forOne());
  }

  public execute(context: Context, claim: Claim): StepDecision {
    const decision = claimDecision.get(context);
    if (decision?.outcome === "APPROVED") {
      return goTo(ReimburseClaim, claim);
    }
    return gracefulComplete("REJECTED");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pay the approved claim through payroll with a stable reference so it is paid exactly once."
class ReimburseClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly payroll: PayrollService) {}

  public getStepType(): string {
    return "ReimburseClaim";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: PAYROLL_CALL_TIMEOUT_MS + 10_000,
      executeRetry: {
        initialIntervalMs: 2_000,
        maximumIntervalMs: 30_000,
        maximumAttempts: 4,
        totalDurationMs: 4 * (PAYROLL_CALL_TIMEOUT_MS + 10_000) + 90_000,
      },
      executeFailure: ExecuteFailure.proceedTo(PausePayrollRetry),
    };
  }

  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // The same reference on every attempt, retry, and pause cycle: payroll pays it once,
    // including when an earlier attempt timed out after payroll had already paid.
    const result = await this.payroll.pay(
      {
        reference: payrollReferenceFor(claim.claimNumber),
        employee: claim.employee,
        amountUsd: claim.amountUsd,
      },
      AbortSignal.timeout(PAYROLL_CALL_TIMEOUT_MS),
    );
    paymentNumber.set(context, result.paymentNumber);
    paymentIssue.delete(context);
    claimStatus.set(context, "PAID");
    return gracefulComplete(result.paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Record that payroll is unavailable, pause for a durable delay, then try the payment again."
class PausePayrollRetry implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "PausePayrollRetry";
  }

  public waitFor(context: Context, _claim: Claim): Wait {
    paymentIssue.set(context, "Payroll did not confirm the payment; it will be retried automatically.");
    return Wait.until(Timer.byDuration(PAYROLL_OUTAGE_PAUSE_MS, "payroll-retry"));
  }

  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(ReimburseClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly routeClaim = new RouteClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly pausePayrollRetry = new PausePayrollRetry();

  public constructor(payroll: PayrollService) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.reimburseClaim,
      this.pausePayrollRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimDetails, claimStatus, claimDecision, paymentNumber, paymentIssue],
      channels: [managerDecided, financeDirectorDecided],
    };
  }

  /**
   * Accepts at most one decision. The status lock serializes concurrent deciders and the
   * escalation Step, and the status check under that lock lets exactly one of them win.
   */
  public decideExpenseClaim(context: Context, input: DecideClaimInput): RPCResult<DecideClaimOutput> {
    const status = claimStatus.get(context);
    // Defense in depth: only the claim's own manager may decide as manager.
    if (input.role === "MANAGER" && input.actorId !== claimDetails.get(context)?.manager) {
      return { output: { accepted: false, reason: "NOT_AUTHORIZED" } };
    }
    if (status === "APPROVED" || status === "REJECTED" || status === "PAID") {
      return { output: { accepted: false, reason: "ALREADY_DECIDED" } };
    }
    const expected: ClaimStatus = input.role === "MANAGER" ? "PENDING_MANAGER" : "PENDING_FINANCE_DIRECTOR";
    if (status !== expected) {
      return { output: { accepted: false, reason: "NOT_THIS_DECIDERS_TURN" } };
    }
    claimDecision.set(context, {
      outcome: input.approve ? "APPROVED" : "REJECTED",
      decidedBy: input.role,
      actorId: input.actorId,
      comment: input.comment,
    });
    claimStatus.set(context, input.approve ? "APPROVED" : "REJECTED");
    if (input.role === "MANAGER") {
      managerDecided.publish(context, "decided");
    } else {
      financeDirectorDecided.publish(context, "decided");
    }
    return { output: { accepted: true } };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decideExpenseClaim", {
  inputCodec: decideClaimInputCodec,
  outputCodec: decideClaimOutputCodec,
  lockAttributes: [claimStatus.lock()],
});
