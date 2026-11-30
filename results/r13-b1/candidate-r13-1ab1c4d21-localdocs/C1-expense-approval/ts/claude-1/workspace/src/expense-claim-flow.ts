import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  StepRef,
  Timer,
  Wait,
  deadEnd,
  gracefulComplete,
  goTo,
  jsonCodec,
  rpc,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export const AUTO_APPROVE_LIMIT_USD = 500;
/** Business rule: 3 days. Overridable only so a test environment can use a shorter wait. */
export const MANAGER_DEADLINE_MS = Number(process.env.MANAGER_DEADLINE_SECONDS ?? 3 * 24 * 3600) * 1000;
export const MANAGER_TIMER_ID = "manager-deadline";

export type DeciderRole = "manager" | "finance_director";
export type ClaimStatus = "awaiting_decision" | "approved" | "rejected" | "paid" | "payment_failed";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface Decision {
  readonly source: DeciderRole | "automatic";
  readonly approved: boolean;
  readonly decidedBy: string;
  readonly comment?: string;
}

/** The one current-state record of a claim. Read by employees, managers and the finance director. */
export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  /** Who has to decide now; null when nobody does. */
  readonly awaiting: DeciderRole | null;
  readonly awaitingPerson: string | null;
  readonly decision?: Decision;
  readonly escalatedToFinanceDirector: boolean;
  readonly paymentNumber?: string;
  readonly paymentError?: string;
}

export interface DecisionRequest {
  readonly role: DeciderRole;
  readonly decidedBy: string;
  readonly approved: boolean;
  readonly comment?: string;
}

export interface DecisionOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly state: ClaimState;
}

function requireString(v: unknown, name: string): string {
  if (typeof v !== "string" || v.trim() === "") throw new TypeError(`${name} must be a non-empty string`);
  return v;
}

export const claimCodec = jsonCodec<Claim>({
  typeName: "Claim",
  decode: (value) => {
    const c = value as Partial<Claim>;
    if (typeof c.amountUsd !== "number" || !Number.isFinite(c.amountUsd) || c.amountUsd <= 0) {
      throw new TypeError("amountUsd must be a positive number");
    }
    return {
      claimNumber: requireString(c.claimNumber, "claimNumber"),
      employee: requireString(c.employee, "employee"),
      manager: requireString(c.manager, "manager"),
      amountUsd: c.amountUsd,
      description: typeof c.description === "string" ? c.description : "",
    };
  },
});

const claimStateCodec = jsonCodec<ClaimState>({ typeName: "ClaimState", decode: (v) => v as ClaimState });
const decisionRequestCodec = jsonCodec<DecisionRequest>({
  typeName: "DecisionRequest",
  decode: (value) => {
    const r = value as Partial<DecisionRequest>;
    if (r.role !== "manager" && r.role !== "finance_director") throw new TypeError("role must be manager or finance_director");
    if (typeof r.approved !== "boolean") throw new TypeError("approved must be a boolean");
    return {
      role: r.role,
      decidedBy: requireString(r.decidedBy, "decidedBy"),
      approved: r.approved,
      comment: typeof r.comment === "string" ? r.comment : undefined,
    };
  },
});
const decisionOutcomeCodec = jsonCodec<DecisionOutcome>({ typeName: "DecisionOutcome", decode: (v) => v as DecisionOutcome });

const claimState = new Attribute("claim-state", claimStateCodec);
// Wake-up signals only; the decision itself is recorded in claim-state under the lock.
const managerDecisionSignal = new Channel("manager-decision-signal", claimCodec);
const directorDecisionSignal = new Channel("finance-director-decision-signal", claimCodec);

export interface PayrollPayment {
  readonly reference: string;
  readonly claimNumber: string;
  readonly employee: string;
  readonly amountUsd: number;
}
export type PayrollClient = (payment: PayrollPayment, signal: AbortSignal) => Promise<string>;

/** Calls the provided payroll service. Throws on any non-200 so the Step retries with the same reference. */
export function httpPayrollClient(baseUrl: string): PayrollClient {
  return async (payment, signal) => {
    const response = await fetch(`${baseUrl}/payroll/payments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: payment.reference,
        claim_number: payment.claimNumber,
        employee: payment.employee,
        amount_usd: payment.amountUsd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok) throw new Error(`payroll responded ${response.status}`);
    const body = (await response.json()) as { payment_number?: string };
    if (typeof body.payment_number !== "string") throw new Error("payroll response has no payment_number");
    return body.payment_number;
  };
}

export function awaitingState(claim: Claim, role: DeciderRole, escalated: boolean): ClaimState {
  return {
    claim,
    status: "awaiting_decision",
    awaiting: role,
    awaitingPerson: role === "manager" ? claim.manager : "finance director",
    escalatedToFinanceDirector: escalated,
  };
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Records the claim and approves it automatically at 500 USD or less, otherwise asks the manager."
class SubmitClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "SubmitClaim";
  }
  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVE_LIMIT_USD) {
      claimState.set(context, {
        claim,
        status: "approved",
        awaiting: null,
        awaitingPerson: null,
        escalatedToFinanceDirector: false,
        decision: { source: "automatic", approved: true, decidedBy: "system", comment: "at or below 500 USD" },
      });
      return goTo(new StepRef("PayClaim"), claim);
    }
    claimState.set(context, awaitingState(claim, "manager", false));
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

// dex:group group-id:decision group-label:"Approval"
// dex:explanation text:"Waits up to 3 days for the manager's decision, then moves the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitManagerDecision";
  }
  public getStepOptions(): StepOptions {
    // Same lock as the decision RPC: the deadline move and a decision cannot both win.
    return { executeLockAttributes: [claimState.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(managerDecisionSignal.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, MANAGER_TIMER_ID));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const state = claimState.get(context)!;
    // A decision admitted (and acknowledged) before this Step took the lock always counts.
    if (state.decision) return applyDecision(context, state, claim);
    if (context.hasTimerFired()) {
      claimState.set(context, awaitingState(claim, "finance_director", true));
      return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
    }
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

// dex:group group-id:decision group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimState.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(directorDecisionSignal.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const state = claimState.get(context)!;
    if (state.decision) return applyDecision(context, state, claim);
    return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
  }
}

function applyDecision(context: Context, state: ClaimState, claim: Claim): StepDecision {
  if (state.decision!.approved) {
    claimState.set(context, { ...state, status: "approved" });
    return goTo(new StepRef("PayClaim"), claim);
  }
  claimState.set(context, { ...state, status: "rejected" });
  return gracefulComplete("rejected");
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through payroll with a fixed reference, retrying until payroll answers."
class PayClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payroll: PayrollClient) {}
  public getStepType(): string {
    return "PayClaim";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      // Payroll may be down for hours: keep retrying for 30 days (backoff caps at ~100 s).
      executeRetry: { totalDurationMs: 30 * 24 * 3600 * 1000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordPaymentFailure")),
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Stable across retries, overlapping attempts and time travel: derived from the business key.
    const reference = `expense-claim-${claim.claimNumber}`;
    const paymentNumber = await this.payroll(
      { reference, claimNumber: claim.claimNumber, employee: claim.employee, amountUsd: claim.amountUsd },
      context.cancellationSignal,
    );
    // No decision RPC writes the state after approval, so no lock is needed here.
    const state = claimState.get(context)!;
    claimState.set(context, { ...state, status: "paid", paymentNumber });
    return gracefulComplete(paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Records that payroll could not be reached for the whole retry window so finance can follow up."
class RecordPaymentFailure implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "RecordPaymentFailure";
  }
  public execute(context: Context, _claim: Claim): StepDecision {
    const state = claimState.get(context)!;
    claimState.set(context, { ...state, status: "payment_failed", paymentError: context.recoveryError?.detail ?? "payroll unavailable" });
    return gracefulComplete("payment_failed");
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly submitClaim = new SubmitClaim();
  private readonly awaitManager = new AwaitManagerDecision();
  private readonly awaitDirector = new AwaitFinanceDirectorDecision();
  private readonly payClaim: PayClaim;
  private readonly recordFailure = new RecordPaymentFailure();

  public constructor(payroll: PayrollClient) {
    this.payClaim = new PayClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.submitClaim).otherSteps(
      this.awaitManager,
      this.awaitDirector,
      this.payClaim,
      this.recordFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimState], channels: [managerDecisionSignal, directorDecisionSignal] };
  }

  /**
   * Records a decision. Holds the claim-state lock, so concurrent decisions are serialized:
   * the first is accepted, any other sees a recorded decision (or a different stage) and is not accepted.
   * A held lock fails the call with RpcLockConflictError; the caller retries.
   */
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionOutcomeCodec, lockAttributes: [claimState.lock()] })
  public submitDecision(context: Context, request: DecisionRequest): RPCResult<DecisionOutcome> {
    const state = claimState.get(context);
    if (!state) return { output: { accepted: false, reason: "claim not initialised", state: undefined as unknown as ClaimState } };
    const reject = (reason: string): RPCResult<DecisionOutcome> => ({ output: { accepted: false, reason, state } });
    if (state.decision) {
      return reject(`decision not accepted: the claim was already decided by ${state.decision.source}`);
    }
    if (state.awaiting !== request.role) {
      return reject(
        state.awaiting
          ? `decision not accepted: the claim now waits for the ${state.awaiting}`
          : "decision not accepted: the claim no longer waits for a decision",
      );
    }
    if (request.role === "manager" && request.decidedBy !== state.claim.manager) {
      return reject(`decision not accepted: ${request.decidedBy} is not the manager of this claim`);
    }
    const decision: Decision = {
      source: request.role,
      approved: request.approved,
      decidedBy: request.decidedBy,
      comment: request.comment,
    };
    const next: ClaimState = { ...state, decision, status: request.approved ? "approved" : "rejected", awaiting: null, awaitingPerson: null };
    claimState.set(context, next);
    (request.role === "manager" ? managerDecisionSignal : directorDecisionSignal).publish(context, state.claim);
    return { output: { accepted: true, state: next } };
  }
}

export { claimState };
