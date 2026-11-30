import {
  Attribute, Channel, StepList, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, StepRef,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  AUTO_APPROVE_LIMIT_USD, claimCodec, claimStateCodec, decisionInputCodec, decisionResultCodec,
  type Claim, type ClaimState, type DecisionInput, type DecisionResult,
} from "./claim.js";

export const claimState = new Attribute("claim-state", claimStateCodec);
/** Wakes the waiting Step; the decision itself lives in claimState. */
const decisionSignal = new Channel("decision-signal", claimCodec);

export interface FlowDeps {
  readonly payrollBaseUrl: string;
  /** Time the manager has before the claim moves to the finance director. */
  readonly managerDeadlineMs: number;
}

const DAY_MS = 24 * 3600_000;

function current(context: Context): ClaimState {
  const s = claimState.get(context);
  if (!s) throw new Error("claim state missing");
  return s;
}

class Intake implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "Intake"; }
  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVE_LIMIT_USD) {
      claimState.set(context, {
        claim, status: "approved", escalated: false,
        decision: { source: "auto", approved: true, comment: "auto-approved: at or below limit" },
      });
      return goTo(new StepRef("Reimburse"), claim);
    }
    claimState.set(context, { claim, status: "pending_manager", awaitingDecisionFrom: "manager", escalated: false });
    return goTo(new StepRef("AwaitManagerDecision"), claim);
  }
}

class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly deadlineMs: number) {}
  public getStepType(): string { return "AwaitManagerDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(decisionSignal.forOne(), Timer.byDuration(this.deadlineMs, "manager-deadline"));
  }
  public execute(context: Context, claim: Claim): StepDecision {
    // Under the same lock the decision RPC takes, so a decision admitted before this point is seen.
    const state = current(context);
    if (state.status === "approved") return goTo(new StepRef("Reimburse"), claim);
    if (state.status === "rejected") return gracefulComplete("rejected");
    if (!context.hasTimerFired()) throw new Error("woken without a decision");
    claimState.set(context, { ...state, status: "pending_finance_director", awaitingDecisionFrom: "finance_director", escalated: true });
    return goTo(new StepRef("AwaitFinanceDirectorDecision"), claim);
  }
}

class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public getStepType(): string { return "AwaitFinanceDirectorDecision"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [claimState.lock()] }; }
  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(decisionSignal.forOne());
  }
  public execute(context: Context, claim: Claim): StepDecision {
    const state = current(context);
    if (state.status === "approved") return goTo(new StepRef("Reimburse"), claim);
    if (state.status === "rejected") return gracefulComplete("rejected");
    throw new Error("woken without a decision");
  }
}

class Reimburse implements Step<Claim> {
  public readonly inputCodec = claimCodec;
  public constructor(private readonly payrollBaseUrl: string) {}
  public getStepType(): string { return "Reimburse"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 120_000,
      // Payroll can be down for hours: keep retrying for 30 days.
      executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 60_000, totalDurationMs: 30 * DAY_MS },
    };
  }
  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Reference derived from the claim number: identical across retries, so payroll pays once.
    // A 503 or a 504 (paid, but timed out) throws and is retried with the same reference.
    const response = await fetch(`${this.payrollBaseUrl}/payroll/payments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference: `expense-claim-${claim.claimNumber}`,
        claim_number: claim.claimNumber,
        employee: claim.employee,
        amount_usd: claim.amountUsd,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) throw new Error(`payroll responded ${response.status}`);
    const body = (await response.json()) as { payment_number?: unknown };
    if (typeof body.payment_number !== "string" || body.payment_number === "") {
      throw new Error("payroll response lacks payment_number");
    }
    claimState.set(context, { ...current(context), status: "paid", awaitingDecisionFrom: undefined, paymentNumber: body.payment_number });
    return gracefulComplete(body.payment_number);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly intake = new Intake();
  private readonly awaitManager: AwaitManagerDecision;
  private readonly awaitFinance = new AwaitFinanceDirectorDecision();
  private readonly reimburse: Reimburse;

  public constructor(deps: FlowDeps) {
    this.awaitManager = new AwaitManagerDecision(deps.managerDeadlineMs);
    this.reimburse = new Reimburse(deps.payrollBaseUrl);
  }

  public getFlowType(): string { return "ExpenseClaimFlow"; }
  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.intake).otherSteps(this.awaitManager, this.awaitFinance, this.reimburse);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimState], channels: [decisionSignal] };
  }

  /** Records at most one decision. Runs under the claim-state lock, so concurrent deciders are serialized. */
  public decideClaim(context: Context, input: DecisionInput): RPCResult<DecisionResult> {
    const state = claimState.get(context);
    if (!state) return { output: { accepted: false, reason: "claim is not ready yet" } };
    if (state.status !== "pending_manager" && state.status !== "pending_finance_director") {
      return { output: { accepted: false, reason: `claim already ${state.status}` } };
    }
    if (state.awaitingDecisionFrom !== input.role) {
      return { output: { accepted: false, reason: `claim is now awaiting the ${state.awaitingDecisionFrom}` } };
    }
    if (input.role === "manager" && input.decidedBy !== state.claim.manager) {
      return { output: { accepted: false, reason: "only the employee's manager may decide at this stage" } };
    }
    claimState.set(context, {
      ...state,
      status: input.approve ? "approved" : "rejected",
      awaitingDecisionFrom: undefined,
      decision: { source: input.role, approved: input.approve, decidedBy: input.decidedBy, comment: input.comment },
    });
    decisionSignal.publish(context, state.claim);
    return { output: { accepted: true } };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decideClaim", {
  inputCodec: decisionInputCodec,
  outputCodec: decisionResultCodec,
  lockAttributes: [claimState.lock()],
});

