import {
  Attribute, deadEnd, declareRPCMethod, ExecuteFailure, goTo, InitialAttribute,
  jsonCodec, StepList, StepMovement, StepRef, stringCodec, Timer, voidCodec, Wait,
} from "@superdurable/dex";
import type {
  Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { parseClaim, parseDecision, requiredReviewer } from "./claim.js";
import type { Claim, Decision, DecisionResult, Review } from "./claim.js";
import { Payroll } from "./payroll.js";

const MANAGER_WINDOW_MS = 3 * 24 * 60 * 60 * 1_000;

export const claimData = new Attribute("claim", jsonCodec<Claim>({
  typeName: "Claim",
  decode: parseClaim,
}));
export const claimReview = new Attribute("review", jsonCodec<Review>());
export const payrollPaymentNumber = new Attribute("payroll-payment-number", stringCodec);

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Route the claim to payroll or start the manager review timer."
class RouteClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "RouteClaim";
  }

  execute(context: Context, _input: void): StepDecision {
    const review = claimReview.get(context);
    if (review.status === "approved" && !review.decision) {
      return goTo(new StepRef("ReimburseClaim"), undefined);
    }
    if (review.status === "pending_manager") {
      return goTo(new StepRef("EscalateReview"), undefined);
    }
    return deadEnd();
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Transfer undecided claims to the finance director when the manager timer fires."
class EscalateReview implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "EscalateReview";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimReview.lock()] };
  }

  waitFor(context: Context): Wait {
    const review = claimReview.get(context);
    const remainingMs = review.status === "pending_manager" ? review.deadlineMs - Date.now() : 0;
    const seconds = Math.max(1, Math.ceil(remainingMs / 1_000));
    return Wait.until(Timer.byDuration(seconds * 1_000, "manager-review-deadline"));
  }

  execute(context: Context): StepDecision {
    if (claimReview.get(context).status === "pending_manager") {
      claimReview.set(context, { status: "pending_finance_director" });
    }
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Reimburse the claim and store the confirmed payroll payment number."
class ReimburseClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly payroll: Payroll) {}

  getStepType(): string {
    return "ReimburseClaim";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 20_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 86_400_000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("WaitToRetryPayroll")),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const paymentNumber = await this.payroll.reimburse(
      claimData.get(context),
      `${context.flowId}:payroll`,
      context.cancellationSignal,
    );
    payrollPaymentNumber.set(context, paymentNumber);
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Start a fresh payroll retry cycle after an extended outage."
class WaitToRetryPayroll implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "WaitToRetryPayroll";
  }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000, "payroll-retry"));
  }

  execute(): StepDecision {
    return goTo(ReimburseClaim, undefined);
  }
}

export class ExpenseClaimFlow implements Flow<void> {
  private readonly routeClaim = new RouteClaim();
  private readonly escalateReview = new EscalateReview();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly waitToRetryPayroll = new WaitToRetryPayroll();

  constructor(payroll: Payroll) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.escalateReview, this.reimburseClaim, this.waitToRetryPayroll,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimData, claimReview, payrollPaymentNumber] };
  }

  initialAttributes(claim: Claim, submittedAtMs: number) {
    const review: Review = claim.amount_usd <= 500
      ? { status: "approved" }
      : { status: "pending_manager", deadlineMs: submittedAtMs + MANAGER_WINDOW_MS };
    return [InitialAttribute.of(claimData, claim), InitialAttribute.of(claimReview, review)];
  }

  decide(context: Context, decision: Decision): RPCResult<DecisionResult> {
    const required = requiredReviewer(claimReview.get(context), Date.now());
    if (!required) return { output: { accepted: false, reason: "already_decided" } };
    if (decision.role !== required) {
      return { output: { accepted: false, reason: "wrong_reviewer", required_role: required } };
    }

    if (decision.decision === "reject") {
      claimReview.set(context, { status: "rejected", decision });
      return { output: { accepted: true, status: "rejected" }, cancelingSteps: [EscalateReview] };
    }

    claimReview.set(context, { status: "approved", decision });
    return {
      output: { accepted: true, status: "approved" },
      cancelingSteps: [EscalateReview],
      nextSteps: [StepMovement.of(ReimburseClaim, undefined)],
    };
  }
}

declareRPCMethod(ExpenseClaimFlow, "decide", {
  inputCodec: jsonCodec<Decision>({ typeName: "Decision", decode: parseDecision }),
  outputCodec: jsonCodec<DecisionResult>(),
  lockAttributes: [claimReview.lock()],
});
