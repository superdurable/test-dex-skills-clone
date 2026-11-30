import {
  Attribute,
  ExecuteFailure,
  StepList,
  StepMovement,
  Timer,
  Wait,
  deadEnd,
  goTo,
  gracefulComplete,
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
import type { PayrollClient } from "./payroll.js";

export const AUTO_APPROVAL_LIMIT_USD = 500;
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;
export const MANAGER_DEADLINE_TIMER_ID = "manager-deadline";

export type DeciderRole = "manager" | "finance_director";

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface Decision {
  readonly role: DeciderRole | "automatic";
  readonly decider: string;
  readonly outcome: "approved" | "rejected";
  readonly comment?: string;
  readonly decidedAt: string;
}

export type ClaimStatus = "pending_decision" | "approved" | "rejected" | "paid";

/** The single, atomically-committed, readable state of a claim. */
export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  /** Who has to decide while status is pending_decision. */
  readonly awaiting?: { readonly role: DeciderRole; readonly person?: string };
  readonly decision?: Decision;
  readonly paymentNumber?: string;
  readonly escalatedToFinanceDirector: boolean;
}

export interface DecisionRequest {
  readonly role: DeciderRole;
  readonly decider: string;
  readonly outcome: "approved" | "rejected";
  readonly comment?: string;
}

export interface DecisionReply {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly state?: ClaimState;
}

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
const claimStateCodec = jsonCodec<ClaimState>({ typeName: "ClaimState" });
const decisionRequestCodec = jsonCodec<DecisionRequest>({ typeName: "DecisionRequest" });
const decisionReplyCodec = jsonCodec<DecisionReply>({ typeName: "DecisionReply" });

export const claimState = new Attribute("claim-state", claimStateCodec);

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approves claims up to 500 USD automatically and routes larger ones to the manager."
class ReceiveClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(
    private readonly reimburse: () => Step<Claim>,
    private readonly managerDeadline: () => Step<Claim>,
  ) {}
  public getStepType(): string {
    return "ReceiveClaim";
  }
  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimState.set(context, {
        claim,
        status: "approved",
        escalatedToFinanceDirector: false,
        decision: { role: "automatic", decider: "system", outcome: "approved", decidedAt: new Date().toISOString() },
      });
      return goTo(this.reimburse(), claim);
    }
    claimState.set(context, {
      claim,
      status: "pending_decision",
      awaiting: { role: "manager", person: claim.manager },
      escalatedToFinanceDirector: false,
    });
    return goTo(this.managerDeadline(), claim);
  }
}

// dex:group group-id:decision group-label:"Manager decision"
// dex:explanation text:"Waits 3 days for the manager; then hands the claim to the finance director."
class ManagerDeadline implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "ManagerDeadline";
  }
  public getStepOptions(): StepOptions {
    // Same lock as the decision RPC, so a decision and the escalation never both win.
    return { executeLockAttributes: [claimState.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(Timer.byDuration(MANAGER_DEADLINE_MS, MANAGER_DEADLINE_TIMER_ID));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const state = claimState.get(context);
    if (state === undefined || state.status !== "pending_decision" || state.awaiting?.role !== "manager") {
      return deadEnd(); // the manager decided first
    }
    claimState.set(context, {
      ...state,
      awaiting: { role: "finance_director" },
      escalatedToFinanceDirector: true,
    });
    // No more Steps: the claim now waits for the finance director's decision RPC, with no deadline.
    return deadEnd();
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through payroll with a stable reference, retrying until it succeeds."
class Reimburse implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(
    private readonly payroll: PayrollClient,
    private readonly stalled: () => Step<Claim>,
  ) {}
  public getStepType(): string {
    return "Reimburse";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 6 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(this.stalled()),
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Same reference on every attempt, retry, and stall cycle: payroll pays once.
    const paymentNumber = await this.payroll.pay(
      {
        reference: `expense-claim-${claim.claimNumber}`,
        claimNumber: claim.claimNumber,
        employee: claim.employee,
        amountUsd: claim.amountUsd,
      },
      context.cancellationSignal,
    );
    const state = claimState.get(context);
    if (state !== undefined) {
      claimState.set(context, { ...state, status: "paid", paymentNumber });
    }
    return gracefulComplete(paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pauses an hour after payroll stayed unavailable for hours, then tries paying again."
class PaymentStalled implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly reimburse: () => Step<Claim>) {}
  public getStepType(): string {
    return "PaymentStalled";
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(Timer.byDuration(60 * 60_000, "payroll-retry"));
  }
  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(this.reimburse(), claim);
  }
}

// dex:group group-id:decision group-label:"Manager decision"
// dex:explanation text:"Closes a rejected claim."
class CloseRejected implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string {
    return "CloseRejected";
  }
  public execute(_context: Context, claim: Claim): StepDecision {
    return gracefulComplete(`rejected:${claim.claimNumber}`);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly receiveClaim: ReceiveClaim;
  private readonly managerDeadline = new ManagerDeadline();
  private readonly reimburse: Reimburse;
  private readonly paymentStalled: PaymentStalled;
  private readonly closeRejected = new CloseRejected();

  public constructor(payroll: PayrollClient) {
    this.receiveClaim = new ReceiveClaim(() => this.reimburse, () => this.managerDeadline);
    this.paymentStalled = new PaymentStalled(() => this.reimburse);
    this.reimburse = new Reimburse(payroll, () => this.paymentStalled);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.receiveClaim).otherSteps(
      this.managerDeadline,
      this.reimburse,
      this.paymentStalled,
      this.closeRejected,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimState] };
  }

  /**
   * The only write path for decisions. It runs under the claim-state lock, so exactly one
   * decision is accepted; any other gets accepted=false. A concurrent call fails fast with
   * RpcLockConflictError and the controller retries it (and then sees the recorded decision).
   */
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionReplyCodec, lockAttributes: [claimState.lock()] })
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionReply> {
    const state = claimState.get(context);
    if (state === undefined) {
      return { output: { accepted: false, reason: "claim not initialized yet" } };
    }
    if (state.status !== "pending_decision" || state.awaiting === undefined) {
      return { output: { accepted: false, reason: `claim is already ${state.status}`, state } };
    }
    if (state.awaiting.role !== request.role) {
      const who = state.awaiting.role === "manager" ? "the manager" : "the finance director";
      return { output: { accepted: false, reason: `this claim is now decided by ${who}, not the ${request.role}`, state } };
    }
    if (request.role === "manager" && request.decider !== state.claim.manager) {
      return { output: { accepted: false, reason: "decider is not this employee's manager", state } };
    }
    const decision: Decision = {
      role: request.role,
      decider: request.decider,
      outcome: request.outcome,
      ...(request.comment !== undefined ? { comment: request.comment } : {}),
      decidedAt: new Date().toISOString(),
    };
    const { awaiting: _awaiting, ...rest } = state;
    const next: ClaimState = { ...rest, status: request.outcome, decision };
    claimState.set(context, next);
    return {
      output: { accepted: true, state: next },
      cancelingSteps: [this.managerDeadline],
      nextSteps: [
        StepMovement.of(request.outcome === "approved" ? this.reimburse : this.closeRejected, state.claim),
      ],
    };
  }
}
