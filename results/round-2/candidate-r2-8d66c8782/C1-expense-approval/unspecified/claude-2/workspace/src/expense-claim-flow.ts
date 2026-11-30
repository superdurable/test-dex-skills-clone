import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  StepList,
  Timer,
  Wait,
  goTo,
  forceFail,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
  voidCodec,
} from "@superdurable/dex";
import type { PayrollService } from "./services.js";

/** Claims up to and including this amount are approved automatically. */
const AUTO_APPROVAL_LIMIT_CENTS = 500_00;
/** The manager has three days; then the finance director takes over. */
const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;
const PAYROLL_CALL_TIMEOUT_MS = 30_000;

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type DecisionSource = "automatic" | "manager" | "finance_director";
export type DecisionOutcome = "approved" | "rejected";

export interface ClaimDecision {
  readonly source: DecisionSource;
  readonly outcome: DecisionOutcome;
  /** The person who decided; absent for automatic approval. */
  readonly decidedBy?: string;
  readonly comment?: string;
}

export interface PendingDecider {
  readonly role: "manager" | "finance_director";
  readonly person: string;
}

export interface DecisionRequest {
  readonly actorId: string;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export type DecisionRefusal =
  | "not_authorized"
  | "not_current_decider"
  | "already_decided";

export interface DecisionResult {
  readonly accepted: boolean;
  readonly refusal?: DecisionRefusal;
}

export type ClaimStatus =
  | "awaiting_manager"
  | "awaiting_finance_director"
  | "approved"
  | "rejected"
  | "paid";

const claimCodec = jsonCodec<ExpenseClaim>({
  typeName: "ExpenseClaim",
  decode: (value) => {
    const c = value as Partial<ExpenseClaim>;
    if (
      typeof c.claimNumber !== "string" || c.claimNumber === "" ||
      typeof c.employee !== "string" || c.employee === "" ||
      typeof c.manager !== "string" || c.manager === "" ||
      typeof c.description !== "string" ||
      typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0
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
const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const r = value as Partial<DecisionRequest>;
    if (
      typeof r.actorId !== "string" ||
      (r.outcome !== "approved" && r.outcome !== "rejected") ||
      (r.comment !== undefined && typeof r.comment !== "string")
    ) {
      throw new TypeError("invalid DecisionRequest");
    }
    return { actorId: r.actorId, outcome: r.outcome, comment: r.comment };
  },
});
const decisionResultCodec = jsonCodec<DecisionResult>();
const claimDecisionCodec = jsonCodec<ClaimDecision>();
const pendingDeciderCodec = jsonCodec<PendingDecider>();

// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Current claim state"
export const claimStatus = new Attribute("claim-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
export const claimDetails = new Attribute("claim-details", claimCodec);
export const pendingDecider = new Attribute("pending-decider", pendingDeciderCodec);
export const claimDecision = new Attribute("claim-decision", claimDecisionCodec);
export const payrollPaymentNumber = new Attribute("payroll-payment-number", stringCodec);

// Only a signal that wakes the waiting Step; the decision itself is the claimDecision Attribute.
const managerDecided = new Channel("manager-decided", voidCodec);
const financeDirectorDecided = new Channel("finance-director-decided", voidCodec);
const paymentRetryRequested = new Channel("payment-retry-requested", voidCodec);

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Register the claim and approve it automatically or ask the manager."
class ReceiveClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "ReceiveClaim";
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    claimDetails.set(context, claim);
    if (Math.round(claim.amountUsd * 100) <= AUTO_APPROVAL_LIMIT_CENTS) {
      claimDecision.set(context, { source: "automatic", outcome: "approved" });
      claimStatus.set(context, "approved");
      return goTo(PayClaim, claim);
    }
    claimStatus.set(context, "awaiting_manager");
    pendingDecider.set(context, { role: "manager", person: claim.manager });
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:manager-review group-label:"Manager review"
// dex:explanation text:"Wait three days for the manager's decision, then hand the claim to the finance director."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly financeDirector: string) {}

  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    // Same lock as the decision RPCs: a decision and the escalation never interleave.
    return { executeLockAttributes: [claimStatus.lock()], executeRetry: { maximumAttempts: 10 } };
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(managerDecided.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    // A decision the RPC accepted counts even if the Timer fired at the same moment.
    const decision = claimDecision.get(context);
    if (decision !== undefined) {
      if (decision.outcome === "approved") {
        claimStatus.set(context, "approved");
        pendingDecider.delete(context);
        return goTo(PayClaim, claim);
      }
      claimStatus.set(context, "rejected");
      pendingDecider.delete(context);
      return gracefulComplete("rejected");
    }
    if (context.hasTimerFired()) {
      claimStatus.set(context, "awaiting_finance_director");
      pendingDecider.set(context, { role: "finance_director", person: this.financeDirector });
      return goTo(AwaitFinanceDirectorDecision, claim);
    }
    // Only a decision or the deadline wakes this Step. Waiting again would restart the three days.
    return forceFail("manager wait ended without a decision or deadline");
  }
}

// dex:group group-id:finance-director-review group-label:"Finance director review"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimStatus.lock()], executeRetry: { maximumAttempts: 10 } };
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.until(financeDirectorDecided.forOne());
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const decision = claimDecision.get(context);
    if (decision?.source === "finance_director" && decision.outcome === "approved") {
      claimStatus.set(context, "approved");
      pendingDecider.delete(context);
      return goTo(PayClaim, claim);
    }
    if (decision?.source === "finance_director") {
      claimStatus.set(context, "rejected");
      pendingDecider.delete(context);
      return gracefulComplete("rejected");
    }
    return forceFail("finance director wait ended without a decision");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll with one fixed reference, retrying until it answers."
class PayClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly payroll: PayrollService) {}

  public getStepType(): string {
    return "PayClaim";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      // Payroll may be down for hours. Back off up to 5 minutes between tries, for up to 14 days.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 5 * 60_000, totalDurationMs: 14 * 24 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(PaymentStalled),
    };
  }

  public async execute(context: AsyncContext, claim: ExpenseClaim): Promise<StepDecision> {
    // The reference never changes between retries, so a repeat after a timeout is the same payment.
    const payment = await this.payroll.reimburse(
      {
        reference: `expense-claim-${context.flowId}`,
        employee: claim.employee,
        amountUsd: claim.amountUsd,
      },
      AbortSignal.timeout(PAYROLL_CALL_TIMEOUT_MS),
    );
    payrollPaymentNumber.set(context, payment.paymentNumber);
    claimStatus.set(context, "paid");
    return gracefulComplete(payment.paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Hold the approved claim until an operator asks for the payment to be tried again."
class PaymentStalled implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "PaymentStalled";
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.until(paymentRetryRequested.forOne());
  }

  public execute(_context: Context, claim: ExpenseClaim): StepDecision {
    return goTo(PayClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly receiveClaim = new ReceiveClaim();
  private readonly awaitManagerDecision: AwaitManagerDecision;
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly paymentStalled = new PaymentStalled();

  public constructor(
    payroll: PayrollService,
    private readonly financeDirector: string,
  ) {
    this.payClaim = new PayClaim(payroll);
    this.awaitManagerDecision = new AwaitManagerDecision(financeDirector);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<ExpenseClaim> {
    return StepList.startStep(this.receiveClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.payClaim,
      this.paymentStalled,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimStatus, claimDetails, pendingDecider, claimDecision, payrollPaymentNumber],
      channels: [managerDecided, financeDirectorDecided, paymentRetryRequested],
    };
  }

  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionResultCodec, lockAttributes: [claimStatus.lock()] })
  public submitManagerDecision(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const claim = claimDetails.get(context);
    if (claim === undefined || claimStatus.get(context) !== "awaiting_manager") {
      return { output: { accepted: false, refusal: claimDecision.get(context) ? "already_decided" : "not_current_decider" } };
    }
    if (request.actorId !== claim.manager) {
      return { output: { accepted: false, refusal: "not_authorized" } };
    }
    if (claimDecision.get(context) !== undefined) {
      return { output: { accepted: false, refusal: "already_decided" } };
    }
    claimDecision.set(context, {
      source: "manager",
      outcome: request.outcome,
      decidedBy: request.actorId,
      comment: request.comment,
    });
    managerDecided.publish(context, undefined);
    return { output: { accepted: true } };
  }

  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionResultCodec, lockAttributes: [claimStatus.lock()] })
  public submitFinanceDirectorDecision(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    if (request.actorId !== this.financeDirector) {
      return { output: { accepted: false, refusal: "not_authorized" } };
    }
    const status = claimStatus.get(context);
    const existing = claimDecision.get(context);
    if (status !== "awaiting_finance_director") {
      // Before the hand-over, or after the claim was decided, the director's decision does not count.
      return { output: { accepted: false, refusal: existing !== undefined ? "already_decided" : "not_current_decider" } };
    }
    if (existing?.source === "finance_director") {
      return { output: { accepted: false, refusal: "already_decided" } };
    }
    claimDecision.set(context, {
      source: "finance_director",
      outcome: request.outcome,
      decidedBy: request.actorId,
      comment: request.comment,
    });
    financeDirectorDecided.publish(context, undefined);
    return { output: { accepted: true } };
  }

  @rpc({ outputCodec: voidCodec })
  public retryClaimPayment(context: Context): void {
    if (claimStatus.get(context) !== "approved") {
      return;
    }
    paymentRetryRequested.publish(context, undefined);
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Current claim state" ui-slot:status
  // dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
  @rpc({ name: "GetDexSummary" })
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "claim-status": claimStatus.get(context) ?? null,
        "payroll-payment-number": payrollPaymentNumber.get(context) ?? null,
      },
    };
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Current claim state" ui-slot:status
  // dex:field attribute-key:pending-decider value-type:json editable:false description:"Who has to decide"
  // dex:field attribute-key:claim-decision value-type:json editable:false description:"Decision that counted"
  // dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
  @rpc({ name: "GetDexDisplay" })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "claim-status": claimStatus.get(context) ?? null,
        "pending-decider": pendingDecider.get(context) ?? null,
        "claim-decision": claimDecision.get(context) ?? null,
        "payroll-payment-number": payrollPaymentNumber.get(context) ?? null,
      },
    };
  }
}
