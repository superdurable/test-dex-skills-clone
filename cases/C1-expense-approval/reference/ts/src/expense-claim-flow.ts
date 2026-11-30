/** ExpenseClaimFlow: approve a claim (automatically, by the manager, or by the finance director) and pay it once. */

import {
  Attribute,
  Channel,
  StepList,
  Timer,
  Wait,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakePayrollService } from "./payroll-service.js";

export const AUTO_APPROVAL_LIMIT_USD = 500;
export const MANAGER_DECISION_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;
export const AWAITING_MANAGER = "awaiting-manager";
export const AWAITING_FINANCE_DIRECTOR = "awaiting-finance-director";
export const CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE = "ClaimNotAwaitingDeciderError";

export type Decider = "manager" | "finance-director";

export interface ExpenseClaim {
  readonly claimNumber: string;
  readonly employee: string;
  readonly manager: string;
  readonly amountUsd: number;
  readonly description: string;
}

export interface ClaimDecisionRequest {
  readonly decider: Decider;
  readonly comment?: string;
}

export interface ClaimDecision {
  readonly approved: boolean;
  readonly decider: Decider;
  readonly comment: string;
}

export const claimStatus = new Attribute("claim-status", stringCodec);
export const paymentNumber = new Attribute("payment-number", stringCodec);
export const decisionComment = new Attribute("decision-comment", stringCodec);

export const claimDecisions = new Channel("claim-decisions", jsonCodec<ClaimDecision>());

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approve small claims automatically and send larger ones to the manager."
class CheckClaim implements Step<ExpenseClaim> {
  public getStepType(): string {
    return "CheckClaim";
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimStatus.set(context, "approved");
      return goTo(ReimburseClaim, claim);
    }
    claimStatus.set(context, AWAITING_MANAGER);
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager's decision, or escalate after 3 days."
class AwaitManagerDecision implements Step<ExpenseClaim> {
  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    // The status lock orders this Execute against the decision RPCs.
    return { executeLockAttributes: [claimStatus.lock()] };
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.anyOf(claimDecisions.forOne(), Timer.byDuration(MANAGER_DECISION_DEADLINE_MS));
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    if (context.hasTimerFired()) {
      if (claimStatus.get(context) !== AWAITING_MANAGER) {
        // A decision was accepted just as the deadline passed; take it from the Channel.
        return goTo(AwaitManagerDecision, claim);
      }
      claimStatus.set(context, AWAITING_FINANCE_DIRECTOR);
      return goTo(AwaitDirectorDecision, claim);
    }
    if (recordDecisionComment(context)) {
      return goTo(ReimburseClaim, claim);
    }
    return goTo(CloseRejectedClaim, claim);
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the finance director's decision, with no deadline."
class AwaitDirectorDecision implements Step<ExpenseClaim> {
  public getStepType(): string {
    return "AwaitDirectorDecision";
  }

  public waitFor(_context: Context, _claim: ExpenseClaim): Wait {
    return Wait.until(claimDecisions.forOne());
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    if (recordDecisionComment(context)) {
      return goTo(ReimburseClaim, claim);
    }
    return goTo(CloseRejectedClaim, claim);
  }
}

/** Records the consumed decision's comment and returns whether it approved the claim. */
function recordDecisionComment(context: Context): boolean {
  const decision = claimDecisions.results(context)[0]!;
  decisionComment.set(context, decision.comment);
  return decision.approved;
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the claim through payroll, once per claim."
class ReimburseClaim implements Step<ExpenseClaim> {
  public constructor(private readonly payroll: FakePayrollService) {}

  public getStepType(): string {
    return "ReimburseClaim";
  }

  public getStepOptions(): StepOptions {
    // Payroll can be down for hours; keep trying for a day.
    return {
      executeRetry: {
        initialIntervalMs: 30_000,
        backoffCoefficient: 2,
        maximumIntervalMs: 30 * 60_000,
        totalDurationMs: 24 * 60 * 60_000,
      },
    };
  }

  public execute(context: Context, claim: ExpenseClaim): StepDecision {
    const issued = this.payroll.reimburse(claim.claimNumber, claim.amountUsd, `reimburse-${context.flowId}`);
    paymentNumber.set(context, issued);
    claimStatus.set(context, "paid");
    return gracefulComplete("paid");
  }
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Close a rejected claim."
class CloseRejectedClaim implements Step<ExpenseClaim> {
  public getStepType(): string {
    return "CloseRejectedClaim";
  }

  public execute(_context: Context, _claim: ExpenseClaim): StepDecision {
    return gracefulComplete("rejected");
  }
}

class ClaimNotAwaitingDeciderError extends Error {
  public constructor(decider: Decider) {
    super(`this claim is not waiting for a decision from the ${decider}`);
    this.name = CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE;
  }
}

export class ExpenseClaimFlow implements Flow<ExpenseClaim> {
  private readonly checkClaim = new CheckClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitDirectorDecision = new AwaitDirectorDecision();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly closeRejectedClaim = new CloseRejectedClaim();

  public constructor(payroll: FakePayrollService) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps() {
    return StepList.startStep(this.checkClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitDirectorDecision,
      this.reimburseClaim,
      this.closeRejectedClaim,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [claimStatus, paymentNumber, decisionComment],
      channels: [claimDecisions],
    };
  }

  @rpc({ lockAttributes: [claimStatus.lock()] })
  public approveClaim(context: Context, input: ClaimDecisionRequest): void {
    recordDecision(context, input, true);
  }

  @rpc({ lockAttributes: [claimStatus.lock()] })
  public rejectClaim(context: Context, input: ClaimDecisionRequest): void {
    recordDecision(context, input, false);
  }
}

function recordDecision(context: Context, input: ClaimDecisionRequest, approved: boolean): void {
  const expected = input.decider === "manager" ? AWAITING_MANAGER : AWAITING_FINANCE_DIRECTOR;
  if (claimStatus.get(context) !== expected) {
    throw new ClaimNotAwaitingDeciderError(input.decider);
  }
  claimStatus.set(context, approved ? "approved" : "rejected");
  claimDecisions.publish(context, { approved, decider: input.decider, comment: (input.comment ?? "").trim() });
}
