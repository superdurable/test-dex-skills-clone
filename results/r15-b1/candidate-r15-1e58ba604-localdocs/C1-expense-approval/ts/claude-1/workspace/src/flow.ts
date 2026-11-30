import {
  Attribute, Channel, ExecuteFailure, StepList, StepRef, Timer, Wait, booleanCodec, declareRPCMethod,
  gracefulComplete, goTo, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

export const AUTO_APPROVAL_LIMIT_USD = 500;
export const MANAGER_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;

export interface Claim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}
export type Decider = "manager" | "finance_director" | "auto";
export interface Decision {
  readonly decidedBy: Decider;
  readonly actor: string;
  readonly approve: boolean;
  readonly comment?: string;
}
export interface DecisionRequest {
  readonly decidedBy: "manager" | "finance_director";
  readonly actor: string;
  readonly approve: boolean;
  readonly comment?: string;
}
export interface DecisionReply {
  readonly accepted: boolean;
  readonly reason?: string;
}
/** Lifecycle: awaiting_manager -> (awaiting_finance_director) -> approved|rejected -> paid. */
export type Status =
  | "awaiting_manager" | "awaiting_finance_director" | "decision_recorded"
  | "approved" | "rejected" | "paid" | "payment_failed";

function obj<T>(typeName: string, check: (v: any) => boolean) {
  return jsonCodec<T>({ typeName, decode: (v) => { if (!v || typeof v !== "object" || !check(v)) throw new TypeError(`invalid ${typeName}`); return v as T; } });
}
const claimCodec = obj<Claim>("Claim", (v) => typeof v.claimNumber === "string" && typeof v.amountUsd === "number");
const decisionCodec = obj<Decision>("Decision", (v) => typeof v.approve === "boolean");
const requestCodec = obj<DecisionRequest>("DecisionRequest", (v) => typeof v.approve === "boolean" && typeof v.decidedBy === "string");
const replyCodec = obj<DecisionReply>("DecisionReply", (v) => typeof v.accepted === "boolean");

export const claimAttr = new Attribute("claim", claimCodec);
export const statusAttr = new Attribute("status", stringCodec);
export const awaitingAttr = new Attribute("awaiting", stringCodec); // who has to decide now, "" when nobody
export const decisionAttr = new Attribute("decision", decisionCodec); // the one decision that counts
export const paymentNumberAttr = new Attribute("payment-number", stringCodec);
const decisionSignal = new Channel("decision-signal", stringCodec);

export function createPayrollClient(baseUrl: string) {
  return async function pay(claim: Claim, reference: string, signal: AbortSignal): Promise<string> {
    const res = await fetch(`${baseUrl}/payroll/payments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference, claim_number: claim.claimNumber, employee: claim.employee, amount_usd: claim.amountUsd }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.payment_number !== "string") {
      throw new Error(`payroll ${res.status}: ${body.error ?? "unexpected response"}`); // retried with the same reference
    }
    return body.payment_number;
  };
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Records the claim and approves it automatically when it is 500 USD or less."
class SubmitClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "SubmitClaim"; }
  public execute(context: Context, claim: Claim): StepDecision {
    claimAttr.set(context, claim);
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      decisionAttr.set(context, { decidedBy: "auto", actor: "system", approve: true, comment: "auto-approved (500 USD or less)" });
      statusAttr.set(context, "approved");
      awaitingAttr.set(context, "");
      return goTo(new StepRef("PayClaim"), claim);
    }
    statusAttr.set(context, "awaiting_manager");
    awaitingAttr.set(context, "manager");
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

/** Shared by both approval steps: apply the one recorded decision. Runs under the status lock. */
function applyDecision(context: Context, claim: Claim): StepDecision {
  const decision = decisionAttr.get(context)!;
  awaitingAttr.set(context, "");
  if (decision.approve) {
    statusAttr.set(context, "approved");
    return goTo(new StepRef("PayClaim"), claim);
  }
  statusAttr.set(context, "rejected");
  return gracefulComplete("rejected");
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits up to 3 days for the manager, then escalates the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitManagerDecision"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttr.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(decisionSignal.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    // Under the status lock: a decision admitted before this commit wins even if the timer fired first.
    if (statusAttr.get(context) === "decision_recorded") {
      return applyDecision(context, claim);
    }
    statusAttr.set(context, "awaiting_finance_director");
    awaitingAttr.set(context, "finance_director");
    return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitFinanceDirectorDecision"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttr.lock()] };
  }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(decisionSignal.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    return applyDecision(context, claim);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pays the approved claim through payroll with a fixed reference, retrying for days."
class PayClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly pay: ReturnType<typeof createPayrollClient>) {}
  public getStepType(): string { return "PayClaim"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 120_000,
      // Payroll may be down for hours: keep retrying (same reference each time) for 14 days.
      executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 300_000, totalDurationMs: 14 * 24 * 60 * 60 * 1000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordPaymentFailure")),
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Reference derives from the claim number only, so every retry/overlap is one payment.
    const number = await this.pay(claim, `expense-claim-${claim.claimNumber}`, context.cancellationSignal);
    paymentNumberAttr.set(context, number);
    statusAttr.set(context, "paid");
    return gracefulComplete(number);
  }
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Marks the claim as needing finance attention when payroll stayed unreachable for 14 days."
class RecordPaymentFailure implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "RecordPaymentFailure"; }
  public execute(context: Context, _claim: Claim): StepDecision {
    statusAttr.set(context, "payment_failed");
    return gracefulComplete("payment_failed");
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly submit = new SubmitClaim();
  private readonly awaitManager = new AwaitManagerDecision();
  private readonly awaitDirector = new AwaitFinanceDirectorDecision();
  private readonly payStep: PayClaim;
  private readonly failure = new RecordPaymentFailure();

  public constructor(pay: ReturnType<typeof createPayrollClient>) {
    this.payStep = new PayClaim(pay);
  }
  public getFlowType(): string { return "ExpenseClaimFlow"; }
  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.submit).otherSteps(this.awaitManager, this.awaitDirector, this.payStep, this.failure);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimAttr, statusAttr, awaitingAttr, decisionAttr, paymentNumberAttr],
      channels: [decisionSignal],
    };
  }

  /** Records a decision only when it comes from whoever currently has to decide; the first one wins. */
  public decideClaim(context: Context, request: DecisionRequest): RPCResult<DecisionReply> {
    const status = statusAttr.get(context);
    const claim = claimAttr.get(context);
    const reject = (reason: string): RPCResult<DecisionReply> => ({ output: { accepted: false, reason } });
    if (!claim || !status) return reject("claim is not ready for decisions yet");
    if (request.decidedBy === "manager" && request.actor !== claim.manager) {
      return reject("only the employee's manager can decide as manager");
    }
    if (status === "decision_recorded") return reject("another decision was already accepted for this claim");
    if (status !== `awaiting_${request.decidedBy}`) {
      return reject(status === "awaiting_finance_director" || status === "awaiting_manager"
        ? `the claim is waiting for the ${status === "awaiting_manager" ? "manager" : "finance director"}, not the ${request.decidedBy.replace("_", " ")}`
        : `the claim is already ${status}`);
    }
    decisionAttr.set(context, { decidedBy: request.decidedBy, actor: request.actor, approve: request.approve, comment: request.comment });
    statusAttr.set(context, "decision_recorded");
    decisionSignal.publish(context, request.decidedBy);
    return { output: { accepted: true } };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decideClaim", {
  inputCodec: requestCodec,
  outputCodec: replyCodec,
  lockAttributes: [statusAttr.lock()],
  isTransactional: true,
});
void booleanCodec;
