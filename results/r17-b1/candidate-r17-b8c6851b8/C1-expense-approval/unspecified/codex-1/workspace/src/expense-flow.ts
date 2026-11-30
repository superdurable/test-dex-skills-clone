import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait, deadEnd,
  goTo, jsonCodec, rpc, stringCodec, voidCodec,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { claimId, claimView, managerDeadline, parseDecision } from "./claims.js";
import type { Decision, Review, Submission } from "./claims.js";
import type { Payroll } from "./payroll.js";

export const submission = new Attribute("submission", jsonCodec<Submission>({ typeName: "Submission" }));
export const review = new Attribute("review", jsonCodec<Review>({ typeName: "Review" })).writesRequireLock();
export const payment = new Attribute("payment-number", stringCodec);

type DecisionResult = { accepted: true }
  | { accepted: false; reason: "already_decided" | "wrong_role" | "wrong_actor" };

// dex:group group-id:review group-label:"Review expense claim"
// dex:explanation text:"Route the claim to automatic approval or arm the manager review timer."
class RouteClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RouteClaim"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [review.lock()] };
  }

  execute(context: Context, _input: void): StepDecision {
    const claim = submission.get(context);
    if (claim.amount_usd <= 500) {
      return goTo(ReimburseClaim, undefined);
    }
    if (review.get(context)?.kind === "decided") {
      return deadEnd();
    }
    return goTo(EscalateToFinance, undefined);
  }
}

// dex:group group-id:review group-label:"Review expense claim"
// dex:explanation text:"Transfer decision authority to the finance director when the manager deadline fires."
class EscalateToFinance implements Step<void> {
  getStepType(): string { return "EscalateToFinance"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [review.lock()] };
  }

  waitFor(context: Context): Wait {
    const remainingMs = Math.max(0, managerDeadline(submission.get(context)) - Date.now());
    // Dex requires a whole number of seconds on the wire.
    return Wait.until(Timer.byDuration(Math.ceil(remainingMs / 1_000) * 1_000, "manager-deadline"));
  }

  execute(context: Context): StepDecision {
    if (review.get(context) === undefined) {
      review.set(context, { kind: "escalated" });
    }
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Reimburse employee"
// dex:explanation text:"Request reimbursement with the stable claim reference and store the returned payment number."
class ReimburseClaim implements Step<void> {
  constructor(private readonly payroll: Payroll) {}

  getStepType(): string { return "ReimburseClaim"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      heartbeatTimeoutMs: 15_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 24 * 60 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(WaitForPayroll),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const claim = submission.get(context);
    const paymentNumber = await this.payroll.reimburse(claim, claimId(claim.claim_number), context.cancellationSignal);
    payment.set(context, paymentNumber);
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Reimburse employee"
// dex:explanation text:"Wait a minute before starting another retry window after a prolonged payroll outage."
class WaitForPayroll implements Step<void> {
  getStepType(): string { return "WaitForPayroll"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000, "payroll-cooldown"));
  }

  execute(): StepDecision {
    return goTo(ReimburseClaim, undefined);
  }
}

export class ExpenseClaimFlow implements Flow<void> {
  private readonly routeClaim = new RouteClaim();
  private readonly escalateToFinance = new EscalateToFinance();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly waitForPayroll = new WaitForPayroll();

  constructor(payroll: Payroll) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  getFlowType(): string { return "ExpenseClaim"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.escalateToFinance, this.reimburseClaim, this.waitForPayroll,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [submission, review, payment] };
  }

  @rpc({
    inputCodec: jsonCodec<Decision>({ typeName: "Decision", decode: parseDecision }),
    lockAttributes: [review.lock()],
  })
  decide(context: Context, decision: Decision): RPCResult<DecisionResult> {
    const { awaiting } = claimView(submission.get(context), review.get(context), undefined);
    if (awaiting === null) {
      return { output: { accepted: false, reason: "already_decided" } };
    }
    if (decision.role !== awaiting.role) {
      return { output: { accepted: false, reason: "wrong_role" } };
    }
    if (decision.actor !== awaiting.actor) {
      return { output: { accepted: false, reason: "wrong_actor" } };
    }

    review.set(context, { kind: "decided", decision });
    if (decision.decision === "approve") {
      return {
        output: { accepted: true },
        cancelingSteps: [EscalateToFinance],
        nextSteps: [StepMovement.of(ReimburseClaim, undefined)],
      };
    }
    return {
      output: { accepted: true },
      cancelingSteps: [EscalateToFinance],
    };
  }
}
