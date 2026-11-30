import {
  Attribute,
  Channel,
  IndexType,
  StepList,
  Timer,
  Wait,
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
import type { PayrollClient } from "./payroll.js";

// ---------------------------------------------------------------- types

/** Claims up to and including this amount are approved automatically. */
export const AUTO_APPROVAL_LIMIT_USD = 500;
/** How long the manager has before the claim moves to the finance director. */
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60_000;

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type ClaimStatus = "awaiting-decision" | "approved" | "rejected" | "paid";
export type DeciderRole = "manager" | "finance-director";
export type DecisionOutcome = "approved" | "rejected";

/** The one decision that counts. `automatic` is a claim under the limit. */
export interface ClaimDecision {
  readonly decidedBy: DeciderRole | "automatic";
  readonly actorId?: string;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export interface DecideClaimRequest {
  readonly role: DeciderRole;
  readonly actorId: string;
  readonly outcome: DecisionOutcome;
  readonly comment?: string;
}

export type DecideClaimResult =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: "not-your-turn" | "not-authorized" | "already-decided" | "invalid-request";
    };

const nonEmpty = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
};

const claimCodec = jsonCodec<ExpenseClaim>({
  typeName: "ExpenseClaim",
  decode: (value) => {
    const c = value as Partial<ExpenseClaim>;
    if (typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0) {
      throw new TypeError("amountUsd must be a positive number");
    }
    return {
      claimNumber: nonEmpty(c.claimNumber, "claimNumber"),
      employee: nonEmpty(c.employee, "employee"),
      manager: nonEmpty(c.manager, "manager"),
      amountUsd: c.amountUsd,
      description: nonEmpty(c.description, "description"),
    };
  },
});

const decisionCodec = jsonCodec<ClaimDecision>({ typeName: "ClaimDecision" });
const decideRequestCodec = jsonCodec<DecideClaimRequest>({
  typeName: "DecideClaimRequest",
  decode: (value) => {
    const r = value as Partial<DecideClaimRequest>;
    if ((r.role !== "manager" && r.role !== "finance-director") || (r.outcome !== "approved" && r.outcome !== "rejected")) {
      throw new TypeError("invalid decision request");
    }
    return {
      role: r.role,
      actorId: nonEmpty(r.actorId, "actorId"),
      outcome: r.outcome,
      ...(typeof r.comment === "string" && r.comment !== "" ? { comment: r.comment } : {}),
    };
  },
});
const decideResultCodec = jsonCodec<DecideClaimResult>({ typeName: "DecideClaimResult" });

// ---------------------------------------------------------------- state

export const claimDetails = new Attribute("claim-details", claimCodec);
export const claimStatus = new Attribute("claim-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
/** Who must decide now: "manager", "finance-director", or "" when nobody. */
export const pendingDecider = new Attribute("pending-decider", stringCodec);
/** The single accepted decision. Written once, under the claim-status lock. */
export const claimDecision = new Attribute("claim-decision", decisionCodec);
export const paymentNumber = new Attribute("payment-number", stringCodec);

// Wake-up signals only; the decision itself lives in `claimDecision`.
const managerDecisionMade = new Channel("manager-decision-made", stringCodec);
const financeDecisionMade = new Channel("finance-decision-made", stringCodec);

// ---------------------------------------------------------------- steps

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Decide whether the claim is approved automatically or needs the manager."
class ReviewClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "ReviewClaim";
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    claimDetails.set(context, claim);
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimStatus.set(context, "approved");
      pendingDecider.set(context, "");
      claimDecision.set(context, { decidedBy: "automatic", outcome: "approved" });
      return goTo(ReimburseClaim, claim);
    }
    claimStatus.set(context, "awaiting-decision");
    pendingDecider.set(context, "manager");
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait three days for the manager; apply their decision or escalate to the finance director."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    // Escalation and the manager's RPC both change the decision state; serialize them.
    return { executeLockAttributes: [claimStatus.lock()] };
  }
  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(managerDecisionMade.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const decision = claimDecision.get(context);
    if (decision !== undefined) {
      // An accepted manager decision counts even if the deadline became ready at the same time.
      pendingDecider.set(context, "");
      if (decision.outcome === "rejected") {
        claimStatus.set(context, "rejected");
        return gracefulComplete("rejected");
      }
      claimStatus.set(context, "approved");
      return goTo(ReimburseClaim, claim);
    }
    if (context.hasTimerFired()) {
      pendingDecider.set(context, "finance-director");
      return goTo(AwaitFinanceDirectorDecision, claim);
    }
    throw new Error("woken without a decision or a fired deadline");
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director and apply their decision."
class AwaitFinanceDirectorDecision implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.until(financeDecisionMade.forOne());
  }
  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const decision = claimDecision.get(context);
    if (decision === undefined) {
      throw new Error("woken without a finance director decision");
    }
    pendingDecider.set(context, "");
    if (decision.outcome === "rejected") {
      claimStatus.set(context, "rejected");
      return gracefulComplete("rejected");
    }
    claimStatus.set(context, "approved");
    return goTo(ReimburseClaim, claim);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll once, using a stable payment reference."
class ReimburseClaim implements Step<ExpenseClaim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollClient) {}
  public getStepType(): string {
    return "ReimburseClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      // One attempt is bounded; payroll may be unreachable for hours, so retry for weeks.
      executeMethodTimeoutMs: 30_000,
      executeRetry: {
        initialIntervalMs: 5_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 10 * 60_000,
        totalDurationMs: 30 * 24 * 60 * 60_000,
      },
    };
  }
  public async execute(context: AsyncContext, claim: ExpenseClaim): Promise<StepDecision> {
    // The reference never changes across retries, so a payment that succeeded
    // before a timeout is recognized by payroll and is not paid twice.
    const payment = await this.payroll.pay(
      { reference: `expense-claim-${context.flowId}`, employee: claim.employee, amountUsd: claim.amountUsd },
      context.cancellationSignal,
    );
    paymentNumber.set(context, payment.paymentNumber);
    claimStatus.set(context, "paid");
    return gracefulComplete(payment.paymentNumber);
  }
}

// ---------------------------------------------------------------- flow

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly reviewClaim = new ReviewClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly reimburseClaim: ReimburseClaim;

  public constructor(
    payroll: PayrollClient,
    private readonly financeDirectorId: string,
  ) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<ExpenseClaim> {
    return StepList.startStep(this.reviewClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.reimburseClaim,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimDetails, claimStatus, pendingDecider, claimDecision, paymentNumber],
      channels: [managerDecisionMade, financeDecisionMade],
    };
  }

  /**
   * Records the one decision that counts. Under the claim-status lock the first
   * valid caller wins; everyone else gets `accepted: false` with a reason.
   */
  @rpc({
    inputCodec: decideRequestCodec,
    outputCodec: decideResultCodec,
    lockAttributes: [claimStatus.lock()],
  })
  public decideClaim(context: Context, request: DecideClaimRequest): RPCResult<DecideClaimResult> {
    const claim = claimDetails.get(context);
    const turn = pendingDecider.get(context);
    if (claim === undefined || turn === undefined || turn === "") {
      return { output: { accepted: false, reason: claimDecision.get(context) ? "already-decided" : "not-your-turn" } };
    }
    if (request.role !== turn) {
      return { output: { accepted: false, reason: "not-your-turn" } };
    }
    const allowedActor = request.role === "manager" ? claim.manager : this.financeDirectorId;
    if (request.actorId !== allowedActor) {
      return { output: { accepted: false, reason: "not-authorized" } };
    }
    if (claimDecision.get(context) !== undefined) {
      return { output: { accepted: false, reason: "already-decided" } };
    }
    claimDecision.set(context, {
      decidedBy: request.role,
      actorId: request.actorId,
      outcome: request.outcome,
      ...(request.comment !== undefined ? { comment: request.comment } : {}),
    });
    if (request.role === "manager") {
      managerDecisionMade.publish(context, request.actorId);
    } else {
      financeDecisionMade.publish(context, request.actorId);
    }
    return { output: { accepted: true } };
  }
}

