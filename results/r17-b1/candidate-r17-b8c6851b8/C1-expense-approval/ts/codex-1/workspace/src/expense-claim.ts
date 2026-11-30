import {
  Attribute, ExecuteFailure, InitialAttribute, StepList, StepMovement, Timer, Wait,
  deadEnd, declareRPCMethod, goTo, jsonCodec, stringCodec, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  claimFlowId, effectiveReview, parseDecision, pendingReviewer, prepareClaim, requireObject, requireText,
  type Claim, type ClaimInput, type DecisionInput, type DecisionResult, type Review,
} from "./claim.js";
import type { Payroll } from "./payroll.js";

export const claimDetails = new Attribute("claim-details", jsonCodec<Claim>());
export const claimReview = new Attribute("claim-review", jsonCodec<Review>()).writesRequireLock();
export const payrollPaymentNumber = new Attribute("payroll-payment-number", stringCodec);

const decisionCodec = jsonCodec<DecisionInput>({
  typeName: "DecisionInput",
  decode: (value) => ({
    ...parseDecision(value),
    actor: requireText(requireObject(value).actor, "actor"),
  }),
});

export function initialClaimAttributes(input: ClaimInput, director: string) {
  const { claim, review } = prepareClaim(input, director, Date.now());
  return [InitialAttribute.of(claimDetails, claim), InitialAttribute.of(claimReview, review)];
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Route automatically approved claims to payroll and start the manager deadline for other claims."
class RouteClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "RouteClaim";
  }

  execute(context: Context, _input: void): StepDecision {
    if (claimDetails.get(context).manager_deadline_ms === null) {
      return goTo(ReimburseClaim, undefined);
    }
    return goTo(ManagerReviewDeadline, undefined);
  }
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Move an undecided claim to the finance director when the manager deadline expires."
class ManagerReviewDeadline implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "ManagerReviewDeadline";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimReview.lock()] };
  }

  waitFor(context: Context): Wait {
    const deadline = claimDetails.get(context).manager_deadline_ms;
    if (deadline === null) throw new Error("The manager review deadline is missing.");
    const remainingMs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000) * 1000);
    return Wait.until(Timer.byDuration(remainingMs, "manager-deadline"));
  }

  execute(context: Context): StepDecision {
    if (claimReview.get(context).status === "pending_manager") {
      claimReview.set(context, { status: "pending_finance_director" });
    }
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Reimburse the employee using the claim's permanent payroll reference and store the receipt."
class ReimburseClaim implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly payroll: Payroll) {}

  getStepType(): string {
    return "ReimburseClaim";
  }

  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync",
      executeMethodTimeoutMs: 15_000,
      executeRetry: {
        initialIntervalMs: 1_000,
        maximumIntervalMs: 60_000,
        totalDurationMs: 4 * 60 * 60 * 1000,
      },
      executeFailure: ExecuteFailure.proceedTo(WaitToRetryPayroll),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const claim = claimDetails.get(context);
    const paymentNumber = await this.payroll.pay(claim, claimFlowId(claim.claim_number), context.cancellationSignal);
    payrollPaymentNumber.set(context, paymentNumber);
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Pause durably before opening another retry cycle for the same reimbursement."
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
  private readonly managerReviewDeadline = new ManagerReviewDeadline();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly waitToRetryPayroll = new WaitToRetryPayroll();

  constructor(payroll: Payroll) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  getFlowType(): string {
    return "ExpenseClaim";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.managerReviewDeadline, this.reimburseClaim, this.waitToRetryPayroll,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimDetails, claimReview, payrollPaymentNumber] };
  }

  submitDecision(context: Context, input: DecisionInput): RPCResult<DecisionResult> {
    const claim = claimDetails.get(context);
    if (claim[input.role] !== input.actor) {
      return { output: { accepted: false, reason: "forbidden" } };
    }

    const review = effectiveReview(claim, claimReview.get(context), Date.now());
    const reviewer = pendingReviewer(review);
    if (reviewer === null) {
      return { output: { accepted: false, reason: "already_decided" } };
    }
    if (reviewer !== input.role) {
      return { output: { accepted: false, reason: "wrong_reviewer" } };
    }

    const status = input.decision === "approve" ? "approved" : "rejected";
    claimReview.set(context, { status, decision: input });
    if (status === "approved") {
      return {
        output: { accepted: true, status },
        nextSteps: [StepMovement.of(ReimburseClaim, undefined)],
        cancelingSteps: [RouteClaim, ManagerReviewDeadline],
      };
    }
    return {
      output: { accepted: true, status },
      cancelingSteps: [RouteClaim, ManagerReviewDeadline],
    };
  }
}

declareRPCMethod(ExpenseClaimFlow, "submitDecision", {
  inputCodec: decisionCodec,
  outputCodec: jsonCodec<DecisionResult>(),
  lockAttributes: [claimReview.lock()],
});
