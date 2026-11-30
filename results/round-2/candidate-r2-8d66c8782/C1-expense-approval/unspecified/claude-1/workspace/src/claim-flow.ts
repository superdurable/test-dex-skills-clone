import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  StepList,
  Timer,
  Wait,
  booleanCodec,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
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
import type { PayrollService } from "./services.js";

/** Claims at or below this amount (USD cents) are approved automatically. */
export const AUTO_APPROVAL_LIMIT_CENTS = 50_000;
/** The manager has this long before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountCents: number;
  readonly description: string;
}

export type DecisionSource = "system" | "manager" | "financeDirector";

export interface ClaimDecision {
  readonly source: DecisionSource;
  readonly decidedBy: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export interface DecideClaimInput {
  readonly source: "manager" | "financeDirector";
  readonly decidedBy: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export interface DecideClaimResult {
  readonly accepted: boolean;
  readonly reason?: string;
}

export type ClaimStatus = "awaiting-manager" | "awaiting-finance-director" | "approved" | "rejected" | "paid";

export function claimFlowId(claimNumber: string): string {
  return `expense-claim-${claimNumber}`;
}

function decodeClaim(value: unknown): ExpenseClaim {
  const c = value as Partial<ExpenseClaim>;
  if (
    typeof c?.claimNumber !== "string" ||
    typeof c.employee !== "string" ||
    typeof c.manager !== "string" ||
    typeof c.description !== "string" ||
    typeof c.amountCents !== "number" ||
    !Number.isInteger(c.amountCents) ||
    c.amountCents <= 0
  ) {
    throw new TypeError("invalid ExpenseClaim");
  }
  return { claimNumber: c.claimNumber, employee: c.employee, manager: c.manager, amountCents: c.amountCents, description: c.description };
}
export const claimCodec = jsonCodec<ExpenseClaim>({ typeName: "ExpenseClaim", decode: decodeClaim });

const decideInputCodec = jsonCodec<DecideClaimInput>({
  typeName: "DecideClaimInput",
  decode: (value) => {
    const d = value as Partial<DecideClaimInput>;
    if ((d?.source !== "manager" && d?.source !== "financeDirector") || typeof d.decidedBy !== "string" || typeof d.approve !== "boolean") {
      throw new TypeError("invalid DecideClaimInput");
    }
    return { source: d.source, decidedBy: d.decidedBy, approve: d.approve, comment: d.comment };
  },
});
const decideResultCodec = jsonCodec<DecideClaimResult>();
const decisionsCodec = jsonCodec<ClaimDecision[]>();

// Durable state, readable by anyone through the Client.
export const claimAttribute = new Attribute("claim", claimCodec);
export const statusAttribute = new Attribute("status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
/** Who has to decide now: "manager", "financeDirector", or "" when nobody. */
export const pendingDeciderAttribute = new Attribute("pending-decider", stringCodec);
export const decisionsAttribute = new Attribute("decisions", decisionsCodec);
export const paymentNumberAttribute = new Attribute("payroll-payment-number", stringCodec);
export const paymentIssueAttribute = new Attribute("payment-issue", stringCodec);

// Wake-up signals. The decision itself is validated and recorded by the RPC.
const managerDecided = new Channel("manager-decided", voidCodec);
const financeDirectorDecided = new Channel("finance-director-decided", voidCodec);
const paymentRetryRequested = new Channel("payment-retry-requested", voidCodec);

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Applies the auto-approval rule and records the first status."
class EvaluateClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "EvaluateClaim";
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    claimAttribute.set(context, claim);
    if (claim.amountCents <= AUTO_APPROVAL_LIMIT_CENTS) {
      statusAttribute.set(context, "approved");
      pendingDeciderAttribute.set(context, "");
      decisionsAttribute.set(context, [{ source: "system", decidedBy: "auto-approval", approve: true }]);
      return goTo(PayClaim, claim);
    }
    statusAttribute.set(context, "awaiting-manager");
    pendingDeciderAttribute.set(context, "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits up to 3 days for the manager, then escalates to the finance director."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttribute.lock()] };
  }
  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(managerDecided.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    // The status is the source of truth: a decision accepted in the same instant
    // as the deadline still counts, because the RPC and this method share a lock.
    const status = statusAttribute.get(context);
    if (status === "approved") {
      return goTo(PayClaim, claim);
    }
    if (status === "rejected") {
      return gracefulComplete("rejected");
    }
    statusAttribute.set(context, "awaiting-finance-director");
    pendingDeciderAttribute.set(context, "financeDirector");
    return goTo(AwaitFinanceDirectorDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director to decide."
class AwaitFinanceDirectorDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(financeDirectorDecided.forOne());
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    return statusAttribute.get(context) === "approved" ? goTo(PayClaim, claim) : gracefulComplete("rejected");
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pays through payroll with a reference derived from the claim number, so it is paid once."
class PayClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string {
    return "PayClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      // Payroll can be down for hours. Keep retrying with the same reference for days.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 10 * 60_000, totalDurationMs: 7 * 24 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(AwaitPaymentRetry),
    };
  }
  public async execute(context: AsyncContext, claim: ExpenseClaim): Promise<StepDecision> {
    const { paymentNumber } = await this.payroll.pay(
      { reference: `expense-claim-${claim.claimNumber}`, employee: claim.employee, amountCents: claim.amountCents },
      context.cancellationSignal,
    );
    paymentNumberAttribute.set(context, paymentNumber);
    paymentIssueAttribute.delete(context);
    statusAttribute.set(context, "paid");
    return gracefulComplete("paid");
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Holds an approved claim whose payment kept failing until an operator asks for another try."
class AwaitPaymentRetry implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitPaymentRetry";
  }
  public waitFor(context: Context, _claim: ExpenseClaim): Wait {
    paymentIssueAttribute.set(context, "Payroll payment failed repeatedly; waiting for a retry request.");
    return Wait.anyOf(paymentRetryRequested.forOne());
  }
  public execute(_context: Context, claim: ExpenseClaim): StepDecision {
    return goTo(PayClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly evaluateClaim = new EvaluateClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly awaitPaymentRetry = new AwaitPaymentRetry();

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
      this.awaitPaymentRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttribute, statusAttribute, pendingDeciderAttribute, decisionsAttribute, paymentNumberAttribute, paymentIssueAttribute],
      channels: [managerDecided, financeDirectorDecided, paymentRetryRequested],
    };
  }

  /**
   * Accepts at most one decision. The status lock serializes concurrent callers and
   * the deadline escalation; later callers see the new status and are not accepted.
   */
  @rpc({ inputCodec: decideInputCodec, outputCodec: decideResultCodec, lockAttributes: [statusAttribute.lock()] })
  public decideClaim(context: Context, input: DecideClaimInput): RPCResult<DecideClaimResult> {
    const status = statusAttribute.get(context);
    const claim = claimAttribute.get(context);
    const expected =
      status === "awaiting-manager" ? "manager" : status === "awaiting-finance-director" ? "financeDirector" : undefined;
    if (expected === undefined || claim === undefined) {
      const reason = status === undefined ? "claim is not ready for decisions" : `claim is already ${status} or no longer awaits a decision`;
      return { output: { accepted: false, reason } };
    }
    if (input.source !== expected) {
      return {
        output: {
          accepted: false,
          reason: expected === "financeDirector" ? "claim moved to the finance director; only their decision counts" : "claim awaits the manager",
        },
      };
    }
    if (input.source === "manager" && input.decidedBy !== claim.manager) {
      return { output: { accepted: false, reason: "only the employee's manager may decide at this stage" } };
    }
    decisionsAttribute.set(context, [
      ...(decisionsAttribute.get(context) ?? []),
      { source: input.source, decidedBy: input.decidedBy, approve: input.approve, comment: input.comment },
    ]);
    statusAttribute.set(context, input.approve ? "approved" : "rejected");
    pendingDeciderAttribute.set(context, "");
    if (input.source === "manager") {
      managerDecided.publish(context);
    } else {
      financeDirectorDecided.publish(context);
    }
    return { output: { accepted: true } };
  }

  @rpc({ outputCodec: booleanCodec })
  public requestPaymentRetry(context: Context): RPCResult<boolean> {
    paymentRetryRequested.publish(context);
    return { output: true };
  }
}

