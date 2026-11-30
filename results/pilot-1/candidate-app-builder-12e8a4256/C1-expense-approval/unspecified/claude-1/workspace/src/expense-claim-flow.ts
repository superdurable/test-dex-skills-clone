import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  Timer,
  Wait,
  StepList,
  gracefulComplete,
  goTo,
  jsonCodec,
  rpc,
  stringCodec,
} from "@superdurable/dex";
import type { AsyncContext, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions } from "@superdurable/dex";
import type { PayrollService } from "./payroll.js";

/** Claims up to this amount (USD cents) are approved automatically. */
export const AUTO_APPROVAL_LIMIT_CENTS = 50_000;
export const DEFAULT_MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountCents: number;
  readonly description: string;
}

export type ClaimStatus =
  | "AWAITING_MANAGER"
  | "AWAITING_FINANCE_DIRECTOR"
  | "APPROVED"
  | "REJECTED"
  | "PAID";
export type DeciderRole = "manager" | "finance_director";

export interface DecisionInput {
  readonly actor: string;
  readonly role: DeciderRole;
  readonly approve: boolean;
  readonly comment?: string;
}
export interface DecisionRecord {
  readonly role: DeciderRole | "automatic";
  readonly actor: string;
  readonly approved: boolean;
  readonly comment?: string;
}
export interface DecisionOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
}

const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (
      typeof c.claimNumber !== "string" || typeof c.employee !== "string" || typeof c.manager !== "string" ||
      typeof c.description !== "string" || typeof c.amountCents !== "number" || !Number.isInteger(c.amountCents) ||
      c.amountCents <= 0
    ) {
      throw new TypeError("invalid Claim");
    }
    return { claimNumber: c.claimNumber, employee: c.employee, manager: c.manager, amountCents: c.amountCents, description: c.description };
  },
});
const decisionInputCodec = jsonCodec<DecisionInput>({
  typeName: "DecisionInput",
  decode: (value) => {
    const d = value as Partial<DecisionInput>;
    if (
      typeof d.actor !== "string" || (d.role !== "manager" && d.role !== "finance_director") ||
      typeof d.approve !== "boolean" || (d.comment !== undefined && typeof d.comment !== "string")
    ) {
      throw new TypeError("invalid DecisionInput");
    }
    return { actor: d.actor, role: d.role, approve: d.approve, comment: d.comment };
  },
});
const decisionOutcomeCodec = jsonCodec<DecisionOutcome>();
const decisionRecordCodec = jsonCodec<DecisionRecord>();

const claim = new Attribute("claim", claimCodec);
const claimStatus = new Attribute("claim-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
const decision = new Attribute("decision", decisionRecordCodec);
const payrollPaymentNumber = new Attribute("payroll-payment-number", stringCodec);
const paymentIssue = new Attribute("payment-issue", stringCodec);
// Wakes the waiting Step once a decision has been accepted. The decision itself lives in Attributes.
const decisionAccepted = new Channel("decision-accepted", stringCodec);

const STATUS_FOR_ROLE: Record<DeciderRole, ClaimStatus> = {
  manager: "AWAITING_MANAGER",
  finance_director: "AWAITING_FINANCE_DIRECTOR",
};

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Approve claims up to the limit automatically, otherwise ask the manager."
class ReviewClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "ReviewClaim";
  }
  public execute(context: Context, input: Claim): StepDecision {
    claim.set(context, input);
    if (input.amountCents <= AUTO_APPROVAL_LIMIT_CENTS) {
      decision.set(context, { role: "automatic", actor: "system", approved: true });
      claimStatus.set(context, "APPROVED");
      return goTo(PayClaim, input);
    }
    claimStatus.set(context, "AWAITING_MANAGER");
    return goTo(AwaitManagerDecision, input);
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for the manager; after the deadline hand the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly managerDeadlineMs: number) {}
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    // The same lock the decision RPC takes, so a late decision and the escalation cannot both win.
    return { executeLockAttributes: [claimStatus.lock()] };
  }
  public waitFor(_context: Context, _input: Claim): Wait {
    return Wait.anyOf(decisionAccepted.forOne(), Timer.byDuration(this.managerDeadlineMs, "manager-deadline"));
  }
  public execute(context: Context, input: Claim): StepDecision {
    const status = claimStatus.get(context);
    if (status === "AWAITING_MANAGER") {
      // Only the deadline can get here: no decision was accepted. From now on only the finance director counts.
      claimStatus.set(context, "AWAITING_FINANCE_DIRECTOR");
      return goTo(AwaitFinanceDirectorDecision, input);
    }
    if (status === "APPROVED") {
      return goTo(PayClaim, input);
    }
    return gracefulComplete("rejected");
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(_context: Context, _input: Claim): Wait {
    return Wait.anyOf(decisionAccepted.forOne());
  }
  public execute(context: Context, input: Claim): StepDecision {
    if (claimStatus.get(context) === "APPROVED") {
      return goTo(PayClaim, input);
    }
    return gracefulComplete("rejected");
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll under a reference derived from the claim number."
class PayClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string {
    return "PayClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll can be down for hours; keep retrying with the same reference for up to 30 days.
      executeRetry: { initialIntervalMs: 5_000, backoffCoefficient: 2, maximumIntervalMs: 10 * 60_000, totalDurationMs: 30 * 24 * 60 * 60_000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RecordPaymentFailure),
    };
  }
  public async execute(context: AsyncContext, input: Claim): Promise<StepDecision> {
    // The reference is fixed by the claim number, so a retry after a timeout cannot pay twice.
    const payroll = this.payroll;
    const payment = await payroll(
      { reference: `expense-claim-${input.claimNumber}`, employee: input.employee, amountCents: input.amountCents },
      context.cancellationSignal,
    );
    payrollPaymentNumber.set(context, payment.paymentNumber);
    claimStatus.set(context, "PAID");
    return gracefulComplete(payment.paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Record that payroll stayed unavailable until retries ran out, for manual follow-up."
class RecordPaymentFailure implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "RecordPaymentFailure";
  }
  public execute(context: Context, _input: Claim): StepDecision {
    paymentIssue.set(context, `payroll unavailable: ${context.recoveryError?.detail ?? "unknown"}`);
    return gracefulComplete("payment-failed");
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly reviewClaim = new ReviewClaim();
  private readonly awaitManagerDecision: AwaitManagerDecision;
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly recordPaymentFailure = new RecordPaymentFailure();

  public constructor(payroll: PayrollService, managerDeadlineMs: number = DEFAULT_MANAGER_DEADLINE_MS) {
    this.awaitManagerDecision = new AwaitManagerDecision(managerDeadlineMs);
    this.payClaim = new PayClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.reviewClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.payClaim,
      this.recordPaymentFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claim, claimStatus, decision, payrollPaymentNumber, paymentIssue],
      channels: [decisionAccepted],
    };
  }

  /**
   * Records one decision. The status Attribute lock plus the status check make the decision atomic:
   * the first one moves the claim out of the awaiting status, every other one is not accepted.
   */
  @rpc({ inputCodec: decisionInputCodec, outputCodec: decisionOutcomeCodec, lockAttributes: [claimStatus.lock()] })
  public submitDecision(context: Context, input: DecisionInput): RPCResult<DecisionOutcome> {
    const status = claimStatus.get(context);
    if (status !== STATUS_FOR_ROLE[input.role]) {
      return { output: { accepted: false, reason: `claim is ${status ?? "not started"}; ${input.role} decisions no longer count` } };
    }
    if (input.role === "manager" && input.actor !== claim.get(context)?.manager) {
      return { output: { accepted: false, reason: "only the employee's manager can decide at this stage" } };
    }
    decision.set(context, { role: input.role, actor: input.actor, approved: input.approve, comment: input.comment });
    claimStatus.set(context, input.approve ? "APPROVED" : "REJECTED");
    decisionAccepted.publish(context, input.role);
    return { output: { accepted: true } };
  }

  // dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
  // dex:field attribute-key:payment-issue value-type:string editable:false description:"Payment problem"
  @rpc({ name: "GetDexSummary", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "payroll-payment-number": payrollPaymentNumber.get(context) ?? null,
        "payment-issue": paymentIssue.get(context) ?? null,
      },
    };
  }

  // dex:field attribute-key:claim-status value-type:string editable:false description:"Claim status" ui-slot:status
  // dex:field attribute-key:claim value-type:json editable:false description:"Claim"
  // dex:field attribute-key:decision value-type:json editable:false description:"Decision"
  // dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
  @rpc({ name: "GetDexDisplay", outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "claim-status": claimStatus.get(context) ?? null,
        claim: claim.get(context) ?? null,
        decision: decision.get(context) ?? null,
        "payroll-payment-number": payrollPaymentNumber.get(context) ?? null,
      },
    };
  }
}

export const claimAttributes = { claim, claimStatus, decision, payrollPaymentNumber };
