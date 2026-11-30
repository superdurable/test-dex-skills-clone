import {
  Attribute,
  Channel,
  ExecuteFailure,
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

export const AUTO_APPROVAL_LIMIT_USD = 500;
export const DEFAULT_MANAGER_TIMEOUT_MS = 3 * 24 * 60 * 60_000;

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export type Role = "manager" | "finance_director";

export interface Decision {
  readonly approved: boolean;
  /** Who the decision came from; "system" for automatic approval. */
  readonly by: Role | "system";
  readonly comment?: string;
  readonly decidedBy?: string;
}

/** Which stage of the process the claim is in. Always changed under the view lock. */
export type Stage = "manager" | "finance_director" | "decided";

export interface ClaimView {
  readonly claim: Claim;
  readonly stage: Stage;
  readonly decision?: Decision;
}

export interface DecisionRequest {
  readonly by: Role;
  readonly approve: boolean;
  readonly comment?: string;
  readonly user?: string;
}

export interface DecisionReply {
  readonly accepted: boolean;
  readonly reason?: string;
}

export type ClaimStatus =
  | "awaiting_manager_approval"
  | "awaiting_finance_director_approval"
  | "approved"
  | "rejected"
  | "paid";

export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  readonly pendingDecider?: { readonly role: Role; readonly user?: string };
  readonly decision?: Decision;
  readonly paymentNumber?: string;
}

export function deriveState(view: ClaimView, paymentNumber: string | undefined): ClaimState {
  const { claim, stage, decision } = view;
  if (stage === "manager") {
    return { claim, status: "awaiting_manager_approval", pendingDecider: { role: "manager", user: claim.manager } };
  }
  if (stage === "finance_director") {
    return { claim, status: "awaiting_finance_director_approval", pendingDecider: { role: "finance_director" } };
  }
  if (!decision?.approved) {
    return { claim, status: "rejected", decision };
  }
  if (paymentNumber) {
    return { claim, status: "paid", decision, paymentNumber };
  }
  return { claim, status: "approved", decision };
}

function fail(message: string): never {
  throw new TypeError(message);
}

export const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (
      typeof c.claimNumber !== "string" || typeof c.employee !== "string" ||
      typeof c.manager !== "string" || typeof c.description !== "string" ||
      typeof c.amountUsd !== "number"
    ) {
      fail("invalid Claim");
    }
    return c as Claim;
  },
});

const viewAttribute = new Attribute("claim-view", jsonCodec<ClaimView>());
const paymentAttribute = new Attribute("payment-number", stringCodec);
/** Wake-up signal for the review Steps; the decision itself lives in the view. */
const decisionSignal = new Channel("decision-signal", stringCodec);

export interface PayrollClient {
  pay(reference: string, claim: Claim, signal: AbortSignal): Promise<string>;
}

export class HttpPayrollClient implements PayrollClient {
  private readonly baseUrl: string;
  public constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }
  public async pay(reference: string, claim: Claim, signal: AbortSignal): Promise<string> {
    const response = await fetch(`${this.baseUrl}/payroll/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference,
        claim_number: claim.claimNumber,
        employee: claim.employee,
        amount_usd: claim.amountUsd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      // 503 (nothing applied) and 504 (possibly applied) are both retried with the same reference.
      throw new Error(`payroll responded ${response.status}`);
    }
    const body = (await response.json()) as { payment_number?: string };
    if (typeof body.payment_number !== "string") {
      throw new Error("payroll response has no payment_number");
    }
    return body.payment_number;
  }
}

const viewLock = [viewAttribute.lock()];

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Records the claim and auto-approves claims of 500 USD or less."
class SubmitClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "SubmitClaim";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: viewLock };
  }
  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      viewAttribute.set(context, { claim, stage: "decided", decision: { approved: true, by: "system", comment: "auto-approved" } });
      return goTo(Reimburse, claim);
    }
    viewAttribute.set(context, { claim, stage: "manager" });
    return goTo(ManagerReview, claim);
  }
}

// dex:group group-id:review group-label:"Manager review"
// dex:explanation text:"Waits for the manager's decision for the deadline, then escalates to the finance director."
class ManagerReview implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  private readonly timeoutMs: number;
  public constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }
  public getStepType(): string {
    return "ManagerReview";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: viewLock };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(decisionSignal.forOne(), Timer.byDuration(this.timeoutMs, "manager-deadline"));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const view = viewAttribute.get(context);
    // A decision accepted under the lock before this Step took it always counts.
    if (view?.stage === "decided") {
      return view.decision?.approved ? goTo(Reimburse, claim) : gracefulComplete("rejected");
    }
    if (context.hasTimerFired()) {
      viewAttribute.set(context, { claim, stage: "finance_director" });
      return goTo(FinanceDirectorReview, claim);
    }
    return goTo(ManagerReview, claim);
  }
}

// dex:group group-id:review group-label:"Finance director review"
// dex:explanation text:"Waits without deadline for the finance director's decision."
class FinanceDirectorReview implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "FinanceDirectorReview";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: viewLock };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(decisionSignal.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const view = viewAttribute.get(context);
    if (view?.stage === "decided") {
      return view.decision?.approved ? goTo(Reimburse, claim) : gracefulComplete("rejected");
    }
    return goTo(FinanceDirectorReview, claim);
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through payroll with a fixed reference, retrying until it succeeds."
class Reimburse implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  private readonly payroll: PayrollClient;
  public constructor(payroll: PayrollClient) {
    this.payroll = payroll;
  }
  public getStepType(): string {
    return "Reimburse";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * 60_000,
      // Payroll can be down for hours: keep retrying for 30 days with backoff capped at 100s.
      executeRetry: { totalDurationMs: 30 * 24 * 60 * 60_000 },
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Same reference on every attempt, retry and Worker: payroll pays once.
    const reference = `expense-claim-${claim.claimNumber}`;
    const paymentNumber = await this.payroll.pay(reference, claim, context.cancellationSignal);
    paymentAttribute.set(context, paymentNumber);
    return gracefulComplete(paymentNumber);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly submitClaim = new SubmitClaim();
  private readonly managerReview: ManagerReview;
  private readonly financeDirectorReview = new FinanceDirectorReview();
  private readonly reimburse: Reimburse;

  public constructor(payroll: PayrollClient, managerTimeoutMs: number = DEFAULT_MANAGER_TIMEOUT_MS) {
    this.managerReview = new ManagerReview(managerTimeoutMs);
    this.reimburse = new Reimburse(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.submitClaim).otherSteps(
      this.managerReview,
      this.financeDirectorReview,
      this.reimburse,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [viewAttribute, paymentAttribute], channels: [decisionSignal] };
  }

  /**
   * Records a decision if, and only if, the claim is still waiting for that role.
   * Holds the view lock, so of two simultaneous decisions only one is accepted.
   */
  public submitDecision(context: Context, request: DecisionRequest): RPCResult<DecisionReply> {
    const view = viewAttribute.get(context);
    if (view === undefined) {
      return { output: { accepted: false, reason: "claim is not awaiting a decision" } };
    }
    if (view.stage === "decided") {
      return { output: { accepted: false, reason: "claim has already been decided" } };
    }
    if (view.stage !== request.by) {
      return {
        output: {
          accepted: false,
          reason: view.stage === "finance_director"
            ? "claim was escalated; only the finance director can decide it"
            : "claim is awaiting the manager's decision",
        },
      };
    }
    const decision: Decision = {
      approved: request.approve,
      by: request.by,
      ...(request.comment ? { comment: request.comment } : {}),
      ...(request.user ? { decidedBy: request.user } : {}),
    };
    viewAttribute.set(context, { claim: view.claim, stage: "decided", decision });
    decisionSignal.publish(context, request.by);
    return { output: { accepted: true } };
  }
}

declareRPCMethod(ExpenseClaimFlow, "submitDecision", {
  inputCodec: jsonCodec<DecisionRequest>(),
  outputCodec: jsonCodec<DecisionReply>(),
  lockAttributes: viewLock,
});

export { viewAttribute, paymentAttribute };
