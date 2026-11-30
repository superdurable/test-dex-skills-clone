import {
  Attribute,
  Channel,
  ExecuteFailure,
  Timer,
  Wait,
  StepList,
  booleanCodec,
  goTo,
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
} from "@superdurable/dex";

import type { PayrollService } from "./payroll.js";

// ---- Business rules ----------------------------------------------------------------------

/** Claims up to this amount (US dollars, in cents) are approved automatically. */
export const AUTO_APPROVAL_LIMIT_CENTS = 500_00;
/** The manager has this long to decide before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;
export const MANAGER_DEADLINE_TIMER_ID = "manager-deadline";

export type ClaimStatus = "PENDING_MANAGER" | "PENDING_FINANCE_DIRECTOR" | "APPROVED" | "REJECTED" | "PAID";
export type DeciderRole = "manager" | "finance_director";
export type DecisionOutcome = "approve" | "reject";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  /** Integer US cents, so no rounding error can touch the 500 USD threshold. */
  readonly amountCents: number;
  readonly description: string;
}

export interface DecisionRequest {
  readonly role: DeciderRole;
  /** Person making the decision. A manager decision must come from the claim's manager. */
  readonly decider: string;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export type DecisionRejectionReason =
  | "ALREADY_DECIDED"
  | "ESCALATED_TO_FINANCE_DIRECTOR"
  | "NOT_YET_ESCALATED"
  | "NOT_THE_CLAIMS_MANAGER"
  | "NOT_AWAITING_DECISION";

export interface DecisionResult {
  readonly accepted: boolean;
  readonly reason?: DecisionRejectionReason;
}

/** The one decision that counts for a claim. */
export interface DecisionRecord {
  readonly source: DeciderRole | "automatic";
  readonly decider: string;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (
      typeof c.claimNumber !== "string" || c.claimNumber === "" ||
      typeof c.employee !== "string" || c.employee === "" ||
      typeof c.manager !== "string" || c.manager === "" ||
      typeof c.description !== "string" ||
      typeof c.amountCents !== "number" || !Number.isSafeInteger(c.amountCents) || c.amountCents <= 0
    ) {
      throw new TypeError("invalid Claim");
    }
    return {
      claimNumber: c.claimNumber,
      employee: c.employee,
      manager: c.manager,
      amountCents: c.amountCents,
      description: c.description,
    };
  },
});

const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const d = value as Partial<DecisionRequest>;
    if (
      (d.role !== "manager" && d.role !== "finance_director") ||
      typeof d.decider !== "string" || d.decider === "" ||
      (d.outcome !== "approve" && d.outcome !== "reject") ||
      (d.comment !== undefined && typeof d.comment !== "string")
    ) {
      throw new TypeError("invalid DecisionRequest");
    }
    return { role: d.role, decider: d.decider, outcome: d.outcome, comment: d.comment };
  },
});

const decisionResultCodec = jsonCodec<DecisionResult>({
  typeName: "DecisionResult",
  decode: (value) => value as DecisionResult,
});

const decisionRecordCodec = jsonCodec<DecisionRecord>({
  typeName: "DecisionRecord",
  decode: (value) => value as DecisionRecord,
});

// ---- Durable state -----------------------------------------------------------------------

/** Current state of the claim. Every decision is admitted under this Attribute's lock. */
export const claimStatus = new Attribute("claim-status", stringCodec);
/** Who must decide now: "manager", "finance_director", or empty when nobody has to. */
export const awaitingDecisionFrom = new Attribute("awaiting-decision-from", stringCodec);
export const claimDetails = new Attribute("claim-details", claimCodec);
export const decisionRecord = new Attribute("decision-record", decisionRecordCodec);
/** Payroll payment number, set once the claim is paid. */
export const paymentNumber = new Attribute("payment-number", stringCodec);
/** Set while payroll has been unreachable for so long that automatic retries stopped. */
export const paymentStalledNote = new Attribute("payment-stalled-note", stringCodec);

// Decision Channels only wake the waiting Step. The decision itself lives in decisionRecord.
const managerDecisionMade = new Channel("manager-decision-made", stringCodec);
const financeDirectorDecisionMade = new Channel("finance-director-decision-made", stringCodec);
const paymentRetryRequested = new Channel("payment-retry-requested", stringCodec);

// ---- Steps -------------------------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approve claims up to 500 USD automatically and send larger ones to the manager."
class EvaluateClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "EvaluateClaim";
  }

  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountCents <= AUTO_APPROVAL_LIMIT_CENTS) {
      decisionRecord.set(context, { source: "automatic", decider: "system", outcome: "approve" });
      claimStatus.set(context, "APPROVED");
      awaitingDecisionFrom.set(context, "");
      return goTo(PayClaim, claim);
    }
    claimStatus.set(context, "PENDING_MANAGER");
    awaitingDecisionFrom.set(context, "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait three days for the manager, then hand the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimStatus.lock()] };
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    // The Channel is declared first, so a decision wins when it is ready together with the Timer.
    return Wait.anyOf(
      managerDecisionMade.forOne(),
      Timer.byDuration(MANAGER_DEADLINE_MS, MANAGER_DEADLINE_TIMER_ID),
    );
  }

  public execute(context: Context, claim: Claim): StepDecision {
    // A decision accepted by the RPC has already moved the status, even if the Timer fired too.
    const status = claimStatus.get(context);
    if (status === "APPROVED") {
      return goTo(PayClaim, claim);
    }
    if (status === "REJECTED") {
      return gracefulComplete("REJECTED");
    }
    if (context.hasTimerFired()) {
      claimStatus.set(context, "PENDING_FINANCE_DIRECTOR");
      awaitingDecisionFrom.set(context, "finance_director");
      return goTo(AwaitFinanceDirectorDecision, claim);
    }
    throw new Error(`manager wait ended without a decision or a deadline; status ${status}`);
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
    return Wait.until(financeDirectorDecisionMade.forOne());
  }

  public execute(context: Context, claim: Claim): StepDecision {
    if (claimStatus.get(context) === "APPROVED") {
      return goTo(PayClaim, claim);
    }
    return gracefulComplete("REJECTED");
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Reimburse the employee through payroll with a stable reference so the payment happens once."
class PayClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly payroll: PayrollService) {}

  public getStepType(): string {
    return "PayClaim";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll can be down for hours. Retry with a capped backoff for a week before a person steps in.
      executeRetry: {
        initialIntervalMs: 5_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 10 * 60_000,
        totalDurationMs: 7 * 24 * 60 * 60_000,
      },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(HoldStalledPayment),
    };
  }

  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // The reference depends only on the claim number, so every attempt, including one after a
    // timeout that happened after payroll already paid, is the same payment.
    const receipt = await this.payroll.reimburse(
      {
        reference: `expense-claim-${claim.claimNumber}`,
        employee: claim.employee,
        amountCents: claim.amountCents,
      },
      context.cancellationSignal,
    );
    paymentNumber.set(context, receipt.paymentNumber);
    paymentStalledNote.set(context, "");
    claimStatus.set(context, "PAID");
    return gracefulComplete(receipt.paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Record that payroll stayed unreachable and wait for finance to ask for another try."
class HoldStalledPayment implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "HoldStalledPayment";
  }

  public waitFor(context: Context, _claim: Claim): Wait {
    paymentStalledNote.set(context, "Payroll stayed unreachable; automatic retries stopped. Waiting for a retry request.");
    return Wait.until(paymentRetryRequested.forOne());
  }

  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(PayClaim, claim);
  }
}

// ---- Flow --------------------------------------------------------------------------------

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly evaluateClaim = new EvaluateClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly payClaim = new PayClaim(this.payroll);
  private readonly holdStalledPayment = new HoldStalledPayment();

  public constructor(private readonly payroll: PayrollService) {}

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.evaluateClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.payClaim,
      this.holdStalledPayment,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimStatus, awaitingDecisionFrom, claimDetails, decisionRecord, paymentNumber, paymentStalledNote],
      channels: [managerDecisionMade, financeDirectorDecisionMade, paymentRetryRequested],
    };
  }

  /**
   * Admit at most one decision. The lock on claimStatus serializes concurrent callers: the first
   * one moves the status out of its pending state, and every later one is told it was not accepted.
   */
  @rpc({
    inputCodec: decisionRequestCodec,
    outputCodec: decisionResultCodec,
    lockAttributes: [claimStatus.lock()],
  })
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const status = claimStatus.get(context);
    const claim = claimDetails.get(context);

    if (status === "PENDING_MANAGER") {
      if (request.role !== "manager") {
        return { output: { accepted: false, reason: "NOT_YET_ESCALATED" } };
      }
      if (claim === undefined || request.decider !== claim.manager) {
        return { output: { accepted: false, reason: "NOT_THE_CLAIMS_MANAGER" } };
      }
    } else if (status === "PENDING_FINANCE_DIRECTOR") {
      if (request.role !== "finance_director") {
        return { output: { accepted: false, reason: "ESCALATED_TO_FINANCE_DIRECTOR" } };
      }
    } else if (status === "APPROVED" || status === "REJECTED" || status === "PAID") {
      return { output: { accepted: false, reason: "ALREADY_DECIDED" } };
    } else {
      return { output: { accepted: false, reason: "NOT_AWAITING_DECISION" } };
    }

    decisionRecord.set(context, {
      source: request.role,
      decider: request.decider,
      outcome: request.outcome,
      comment: request.comment,
    });
    claimStatus.set(context, request.outcome === "approve" ? "APPROVED" : "REJECTED");
    awaitingDecisionFrom.set(context, "");
    if (request.role === "manager") {
      managerDecisionMade.publish(context, request.decider);
    } else {
      financeDirectorDecisionMade.publish(context, request.decider);
    }
    return { output: { accepted: true } };
  }

  /** Ask for another payment attempt after automatic retries stopped. False when nothing is stalled. */
  @rpc({ outputCodec: booleanCodec, lockAttributes: [paymentStalledNote.lock()] })
  public retryStalledReimbursement(context: Context): RPCResult<boolean> {
    if (!paymentStalledNote.get(context)) {
      return { output: false };
    }
    paymentStalledNote.set(context, "");
    paymentRetryRequested.publish(context, "retry");
    return { output: true };
  }
}
