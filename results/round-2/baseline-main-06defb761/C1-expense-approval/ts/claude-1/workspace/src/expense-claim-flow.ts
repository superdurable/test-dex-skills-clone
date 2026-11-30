import {
  Attribute,
  Channel,
  ExecuteFailure,
  IndexType,
  Wait,
  Timer,
  StepList,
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

export const AUTO_APPROVAL_LIMIT_CENTS = 500_00;
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type ClaimStatus =
  | "pending-manager"
  | "pending-finance-director"
  | "approved"
  | "rejected"
  | "paid";

export type DecisionSource = "automatic" | "manager" | "finance-director";

export interface DecisionRecord {
  readonly source: DecisionSource;
  readonly actorId: string;
  readonly outcome: "approve" | "reject";
  readonly comment?: string;
}

export interface DecisionRequest {
  readonly source: Exclude<DecisionSource, "automatic">;
  readonly actorId: string;
  readonly outcome: "approve" | "reject";
  readonly comment?: string;
}

export type DecisionResult =
  | { readonly accepted: true; readonly status: ClaimStatus }
  | { readonly accepted: false; readonly reason: string; readonly status: ClaimStatus };

const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (
      typeof c.claimNumber !== "string" || typeof c.employee !== "string" ||
      typeof c.manager !== "string" || typeof c.amountUsd !== "number" ||
      typeof c.description !== "string"
    ) {
      throw new TypeError("invalid Claim");
    }
    return c as Claim;
  },
});
const decisionsCodec = jsonCodec<readonly DecisionRecord[]>({ typeName: "DecisionRecords" });
const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const r = value as Partial<DecisionRequest>;
    if (
      (r.source !== "manager" && r.source !== "finance-director") ||
      typeof r.actorId !== "string" || r.actorId === "" ||
      (r.outcome !== "approve" && r.outcome !== "reject") ||
      (r.comment !== undefined && typeof r.comment !== "string")
    ) {
      throw new TypeError("invalid DecisionRequest");
    }
    return r as DecisionRequest;
  },
});
const decisionResultCodec = jsonCodec<DecisionResult>();

// Durable state. The status is the single source of truth for who may decide.
export const claimAttribute = new Attribute("claim", claimCodec);
export const statusAttribute = new Attribute("claim-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
export const decisionsAttribute = new Attribute("decisions", decisionsCodec);
export const paymentNumberAttribute = new Attribute("payment-number", stringCodec);
// Wake-up signal only; the decision itself lives in the attributes above.
const decisionWake = new Channel("decision-wake", stringCodec);

function status(context: Context): ClaimStatus {
  return statusAttribute.get(context) as ClaimStatus;
}

/** Common continuation after a decision is recorded or discovered. */
function afterDecision(context: Context, claim: Claim, current: ClaimStatus): StepDecision | undefined {
  if (current === "approved") return goTo(PayClaim, claim);
  if (current === "rejected") return gracefulComplete("rejected");
  return undefined;
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Stores the claim and auto-approves claims of 500 USD or less."
class ClassifyClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "ClassifyClaim"; }

  public execute(context: Context, claim: Claim): StepDecision {
    claimAttribute.set(context, claim);
    if (Math.round(claim.amountUsd * 100) <= AUTO_APPROVAL_LIMIT_CENTS) {
      statusAttribute.set(context, "approved");
      decisionsAttribute.set(context, [{ source: "automatic", actorId: "system", outcome: "approve" }]);
      return goTo(PayClaim, claim);
    }
    statusAttribute.set(context, "pending-manager");
    decisionsAttribute.set(context, []);
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits up to 3 days for the manager, then moves the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitManagerDecision"; }

  public getStepOptions(): StepOptions {
    // Serializes with the decision RPC, so escalation and a manager decision cannot both win.
    return { executeLockAttributes: [statusAttribute.lock()] };
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(decisionWake.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }

  public execute(context: Context, claim: Claim): StepDecision {
    const current = status(context);
    // A decision accepted before the deadline wins even if the timer is also ready.
    const decided = afterDecision(context, claim, current);
    if (decided) return decided;
    if (current === "pending-manager" && context.hasTimerFired()) {
      statusAttribute.set(context, "pending-finance-director");
      return goTo(AwaitFinanceDirectorDecision, claim);
    }
    throw new Error(`unexpected wake in status ${current}`);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitFinanceDirectorDecision"; }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttribute.lock()] };
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(decisionWake.forOne());
  }

  public execute(context: Context, claim: Claim): StepDecision {
    return afterDecision(context, claim, status(context)) ?? goTo(AwaitFinanceDirectorDecision, claim);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburses the employee through payroll using the claim number as the payment reference."
class PayClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollService) {}
  public getStepType(): string { return "PayClaim"; }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll may be down for hours. Retrying is safe: the reference makes repeats one payment.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 10 * 60_000, totalDurationMs: 7 * 24 * 60 * 60_000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RetryPayment),
    };
  }

  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    const { paymentNumber } = await this.payroll.reimburse(
      { reference: `expense-claim-${claim.claimNumber}`, employee: claim.employee, amountUsd: claim.amountUsd },
      context.cancellationSignal,
    );
    paymentNumberAttribute.set(context, paymentNumber);
    statusAttribute.set(context, "paid");
    return gracefulComplete(paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Starts a fresh retry budget after payroll stayed unavailable; repeating the payment is safe."
class RetryPayment implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "RetryPayment"; }
  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(PayClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly classifyClaim = new ClassifyClaim();
  private readonly awaitManager = new AwaitManagerDecision();
  private readonly awaitDirector = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly retryPayment = new RetryPayment();

  public constructor(payroll: PayrollService) {
    this.payClaim = new PayClaim(payroll);
  }

  public getFlowType(): string { return "ExpenseClaimFlow"; }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.classifyClaim).otherSteps(
      this.awaitManager, this.awaitDirector, this.payClaim, this.retryPayment,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttribute, statusAttribute, decisionsAttribute, paymentNumberAttribute],
      channels: [decisionWake],
    };
  }

  /**
   * Records one decision. Runs under the status lock, so concurrent decisions are
   * serialized and only the first valid one for the current stage is accepted.
   */
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionResultCodec, lockAttributes: [statusAttribute.lock()] })
  public submitClaimDecision(context: Context, request: DecisionRequest): RPCResult<DecisionResult> {
    const current = status(context);
    const reject = (reason: string): RPCResult<DecisionResult> =>
      ({ output: { accepted: false, reason, status: current } });

    const expectedStatus: ClaimStatus = request.source === "manager" ? "pending-manager" : "pending-finance-director";
    if (current !== expectedStatus) {
      const closed = current === "approved" || current === "rejected" || current === "paid";
      return reject(closed ? "claim-already-decided" : `claim-is-${current}`);
    }
    if (request.source === "manager" && request.actorId !== claimAttribute.get(context)?.manager) {
      return reject("not-the-claim-manager");
    }
    const next: ClaimStatus = request.outcome === "approve" ? "approved" : "rejected";
    const record: DecisionRecord = {
      source: request.source,
      actorId: request.actorId,
      outcome: request.outcome,
      ...(request.comment !== undefined ? { comment: request.comment } : {}),
    };
    decisionsAttribute.set(context, [...(decisionsAttribute.get(context) ?? []), record]);
    statusAttribute.set(context, next);
    decisionWake.publish(context, next);
    return { output: { accepted: true, status: next } };
  }
}
