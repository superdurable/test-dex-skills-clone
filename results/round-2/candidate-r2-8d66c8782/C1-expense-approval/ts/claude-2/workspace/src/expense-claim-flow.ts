import {
  Attribute,
  Channel,
  ExecuteFailure,
  Timer,
  Wait,
  StepList,
  declareRPCMethod,
  forceFail,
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

/** Claims up to this amount (500 USD) are approved automatically. */
export const AUTO_APPROVAL_LIMIT_USD_CENTS = 500_00;
/** The manager has this long before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export interface Claim {
  readonly claimNumber: string;
  readonly employeeId: string;
  readonly managerId: string;
  /** Amount in US dollars, as whole cents. */
  readonly amountUsdCents: number;
  readonly description: string;
}

export type DeciderRole = "manager" | "finance-director";
export type ClaimStatus = "awaiting-decision" | "approved" | "rejected" | "paid";

export interface ClaimDecision {
  /** Who decided: the manager, the finance director, or the automatic rule. */
  readonly decidedBy: DeciderRole | "automatic";
  readonly actorId: string;
  readonly outcome: "approved" | "rejected";
  readonly comment?: string;
}

export interface DecisionRequest {
  readonly role: DeciderRole;
  readonly actorId: string;
  readonly approve: boolean;
  readonly comment?: string;
}

export type DecisionResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "not-authorized" | "not-awaiting-this-decider" };

export interface RetryPaymentRequest {
  readonly actorId: string;
}

function validated<T>(typeName: string, check: (value: any) => boolean) {
  return jsonCodec<T>({
    typeName,
    decode: (value) => {
      if (value === null || typeof value !== "object" || !check(value)) {
        throw new TypeError(`invalid ${typeName}`);
      }
      return value as T;
    },
  });
}

const claimCodec = validated<Claim>(
  "Claim",
  (v) =>
    typeof v.claimNumber === "string" &&
    typeof v.employeeId === "string" &&
    typeof v.managerId === "string" &&
    Number.isSafeInteger(v.amountUsdCents) &&
    typeof v.description === "string",
);
const decisionCodec = validated<ClaimDecision>(
  "ClaimDecision",
  (v) => typeof v.decidedBy === "string" && typeof v.actorId === "string" && typeof v.outcome === "string",
);
const decisionRequestCodec = validated<DecisionRequest>(
  "DecisionRequest",
  (v) => (v.role === "manager" || v.role === "finance-director") && typeof v.actorId === "string" && typeof v.approve === "boolean",
);
const decisionResultCodec = validated<DecisionResult>("DecisionResult", (v) => typeof v.accepted === "boolean");
const retryPaymentCodec = validated<RetryPaymentRequest>("RetryPaymentRequest", (v) => typeof v.actorId === "string");

// Durable claim state. Everything readers need is in Attributes.
export const claimAttribute = new Attribute("claim", claimCodec);
export const statusAttribute = new Attribute("status", stringCodec);
/** Who must decide now. Empty when nobody has to. Guards decisions (lock). */
export const awaitingDeciderAttribute = new Attribute("awaiting-decider", stringCodec);
export const decisionAttribute = new Attribute("decision", decisionCodec);
export const paymentNumberAttribute = new Attribute("payroll-payment-number", stringCodec);

const managerDecisions = new Channel("manager-decisions", decisionCodec);
const financeDirectorDecisions = new Channel("finance-director-decisions", decisionCodec);
const paymentRetries = new Channel("payment-retries", stringCodec);

/** Reference that makes payroll treat every attempt for this claim as one payment. */
function payrollReference(claim: Claim): string {
  return `expense-claim-${claim.claimNumber}`;
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approve claims of 500 USD or less automatically; send larger ones to the manager."
class ReviewClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "ReviewClaim";
  }
  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsdCents <= 0) {
      statusAttribute.set(context, "rejected");
      return forceFail(`claim ${claim.claimNumber} has a non-positive amount`);
    }
    claimAttribute.set(context, claim);
    if (claim.amountUsdCents <= AUTO_APPROVAL_LIMIT_USD_CENTS) {
      decisionAttribute.set(context, { decidedBy: "automatic", actorId: "system", outcome: "approved" });
      statusAttribute.set(context, "approved");
      awaitingDeciderAttribute.set(context, "");
      return goTo(ReimburseClaim, claim);
    }
    statusAttribute.set(context, "awaiting-decision");
    awaitingDeciderAttribute.set(context, "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait for the manager for 3 days, then move the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [awaitingDeciderAttribute.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    // Channel first: a decision that was accepted wins over a Timer that fired at the same time.
    return Wait.anyOf(managerDecisions.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const [decision] = managerDecisions.results(context);
    if (decision !== undefined) {
      return decision.outcome === "approved" ? goTo(ReimburseClaim, claim) : gracefulComplete("rejected");
    }
    // Deadline passed without a manager decision: from now on only the finance director counts.
    awaitingDeciderAttribute.set(context, "finance-director");
    return goTo(AwaitFinanceDirectorDecision, claim);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director to approve or reject."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(financeDirectorDecisions.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const [decision] = financeDirectorDecisions.results(context);
    return decision?.outcome === "approved" ? goTo(ReimburseClaim, claim) : gracefulComplete("rejected");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll with one stable reference, retrying until it answers."
class ReimburseClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string {
    return "ReimburseClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      // Payroll can be down for hours; the same reference makes every retry safe, even after a timeout that hid a payment.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 5 * 60_000, totalDurationMs: 24 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(AwaitPaymentRetry),
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    const { paymentNumber } = await this.payroll.reimburse(
      {
        reference: payrollReference(claim),
        employeeId: claim.employeeId,
        amountUsdCents: claim.amountUsdCents,
        description: claim.description,
      },
      context.cancellationSignal,
    );
    paymentNumberAttribute.set(context, paymentNumber);
    statusAttribute.set(context, "paid");
    return gracefulComplete(paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"After payroll stayed unavailable, wait for the finance director to ask for another attempt."
class AwaitPaymentRetry implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitPaymentRetry";
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(paymentRetries.forOne());
  }
  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(ReimburseClaim, claim);
  }
}

/** One expense claim, from submission to payment. The Flow ID is derived from the claim number. */
export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly reviewClaim = new ReviewClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly awaitPaymentRetry = new AwaitPaymentRetry();

  public constructor(
    payroll: PayrollService,
    private readonly financeDirectorId: string,
  ) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.reviewClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.reimburseClaim,
      this.awaitPaymentRetry,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttribute, statusAttribute, awaitingDeciderAttribute, decisionAttribute, paymentNumberAttribute],
      channels: [managerDecisions, financeDirectorDecisions, paymentRetries],
    };
  }

  /**
   * Records a manager or finance director decision. The awaiting-decider lock serializes
   * concurrent callers: the first one is accepted, every other gets accepted=false.
   */
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const claim = claimAttribute.get(context);
    const authorized =
      claim !== undefined &&
      (request.role === "manager" ? request.actorId === claim.managerId : request.actorId === this.financeDirectorId);
    if (!authorized) {
      return { output: { accepted: false, reason: "not-authorized" } };
    }
    if (awaitingDeciderAttribute.get(context) !== request.role) {
      return { output: { accepted: false, reason: "not-awaiting-this-decider" } };
    }
    const decision: ClaimDecision = {
      decidedBy: request.role,
      actorId: request.actorId,
      outcome: request.approve ? "approved" : "rejected",
      ...(request.comment === undefined ? {} : { comment: request.comment }),
    };
    decisionAttribute.set(context, decision);
    statusAttribute.set(context, decision.outcome);
    awaitingDeciderAttribute.set(context, "");
    (request.role === "manager" ? managerDecisions : financeDirectorDecisions).publish(context, decision);
    return { output: { accepted: true } };
  }

  /** Lets the finance director trigger another payroll attempt after automatic retries ran out. */
  public retryClaimPayment(context: Context, request: RetryPaymentRequest): RPCResult<boolean> {
    if (request.actorId !== this.financeDirectorId || statusAttribute.get(context) !== "approved") {
      return { output: false };
    }
    paymentRetries.publish(context, request.actorId);
    return { output: true };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decideClaim", {
  inputCodec: decisionRequestCodec,
  outputCodec: decisionResultCodec,
  lockAttributes: [awaitingDeciderAttribute.lock()],
});
declareRPCMethod(ExpenseClaimFlow, "retryClaimPayment", { inputCodec: retryPaymentCodec, outputCodec: jsonCodec<boolean>() });
