import {
  Attribute,
  Channel,
  ExecuteFailure,
  Timer,
  Wait,
  gracefulComplete,
  goTo,
  rpc,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
  StepList,
} from "@superdurable/dex";
import {
  AUTO_APPROVAL_LIMIT_USD,
  MANAGER_DEADLINE_MS,
  claimCodec,
  claimStatusCodec,
  decisionOutcomeCodec,
  decisionRequestCodec,
  type Claim,
  type ClaimStatus,
  type DecisionOutcome,
  type DecisionRequest,
} from "./model.js";
import type { PayrollService } from "./services.js";

/** Current state of the claim; read by everyone, written under its lock. */
export const claimStatus = new Attribute("claim-status", claimStatusCodec);
/** Accepted decisions only. At most one is ever published per claim. */
const acceptedDecisions = new Channel("accepted-decisions", decisionRequestCodec);

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approves claims up to the limit automatically and routes larger ones to the manager."
class RegisterClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "RegisterClaim";
  }

  public execute(context: Context, claim: Claim): StepDecision {
    if (claim.amountUsd <= AUTO_APPROVAL_LIMIT_USD) {
      claimStatus.set(context, {
        claim,
        stage: "approved",
        escalatedToFinanceDirector: false,
        decision: { decidedBy: "automatic", approved: true },
      });
      return goTo(ReimburseClaim, claim);
    }
    claimStatus.set(context, {
      claim,
      stage: "awaiting-manager-decision",
      pendingDecider: "manager",
      escalatedToFinanceDirector: false,
    });
    return goTo(AwaitManagerDecision, claim);
  }
}

// dex:group group-id:manager group-label:"Manager decision"
// dex:explanation text:"Waits up to three days for the manager, then moves the claim to the finance director."
class AwaitManagerDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitManagerDecision";
  }

  public getStepOptions(): StepOptions {
    // The escalation write must not interleave with an accepted decision.
    return { executeLockAttributes: [claimStatus.lock()] };
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.anyOf(acceptedDecisions.forOne(), Timer.byDuration(MANAGER_DEADLINE_MS, "manager-deadline"));
  }

  public execute(context: Context, claim: Claim): StepDecision {
    const [decision] = acceptedDecisions.results(context);
    if (decision !== undefined) {
      return decision.approve ? goTo(ReimburseClaim, claim) : gracefulComplete("rejected");
    }
    const status = claimStatus.get(context);
    if (status === undefined || status.stage !== "awaiting-manager-decision") {
      // A decision was accepted just before the deadline; its message is still queued.
      return goTo(AwaitManagerDecision, claim);
    }
    claimStatus.set(context, {
      ...status,
      stage: "awaiting-finance-director-decision",
      pendingDecider: "finance-director",
      escalatedToFinanceDirector: true,
    });
    return goTo(AwaitFinanceDirectorDecision, claim);
  }
}

// dex:group group-id:finance-director group-label:"Finance director decision"
// dex:explanation text:"Waits without a deadline for the finance director to approve or reject."
class AwaitFinanceDirectorDecision implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "AwaitFinanceDirectorDecision";
  }

  public waitFor(_context: Context, _claim: Claim): Wait {
    return Wait.until(acceptedDecisions.forOne());
  }

  public execute(context: Context, claim: Claim): StepDecision {
    const [decision] = acceptedDecisions.results(context);
    if (decision?.approve) {
      return goTo(ReimburseClaim, claim);
    }
    return gracefulComplete("rejected");
  }
}

const PAYROLL_RETRY_BUDGET_MS = 7 * 24 * 60 * 60_000;

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through payroll once, using the claim number as the payment reference."
class ReimburseClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly payroll: PayrollService) {}

  public getStepType(): string {
    return "ReimburseClaim";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // Payroll can be down for hours: back off up to 10 minutes between attempts.
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 10 * 60_000, totalDurationMs: PAYROLL_RETRY_BUDGET_MS },
      executeFailure: ExecuteFailure.proceedTo(ResumeReimbursement),
    };
  }

  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    // Same reference on every attempt, so a payment made before a timeout is not repeated.
    const { paymentNumber } = await this.payroll.pay(
      { reference: `expense-claim-${claim.claimNumber}`, employee: claim.employee, amountUsd: claim.amountUsd },
      context.cancellationSignal,
    );
    const status = claimStatus.get(context);
    if (status === undefined) {
      throw new Error(`claim ${claim.claimNumber} has no status`);
    }
    claimStatus.set(context, { ...status, stage: "paid", payrollPaymentNumber: paymentNumber });
    return gracefulComplete(paymentNumber);
  }
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Starts a new retry window after payroll stayed unavailable for the whole budget."
class ResumeReimbursement implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string {
    return "ResumeReimbursement";
  }

  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(ReimburseClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<Claim> {
  private readonly registerClaim = new RegisterClaim();
  private readonly awaitManagerDecision = new AwaitManagerDecision();
  private readonly awaitFinanceDirectorDecision = new AwaitFinanceDirectorDecision();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly resumeReimbursement = new ResumeReimbursement();

  public constructor(payroll: PayrollService) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string {
    return "ExpenseClaimFlow";
  }

  public getSteps(): StepList<Claim> {
    return StepList.startStep(this.registerClaim).otherSteps(
      this.awaitManagerDecision,
      this.awaitFinanceDirectorDecision,
      this.reimburseClaim,
      this.resumeReimbursement,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimStatus], channels: [acceptedDecisions] };
  }

  /**
   * Accepts at most one decision. The status lock serializes concurrent deciders; the
   * first to commit wins, everyone else gets accepted=false.
   */
  @rpc({ inputCodec: decisionRequestCodec, outputCodec: decisionOutcomeCodec, lockAttributes: [claimStatus.lock()] })
  public submitDecision(context: Context, request: DecisionRequest): RPCResult<DecisionOutcome> {
    const status = claimStatus.get(context);
    if (status === undefined || status.pendingDecider === undefined) {
      return { output: { accepted: false, reason: "already-decided" } };
    }
    if (status.pendingDecider !== request.decider) {
      return { output: { accepted: false, reason: "not-the-pending-decider" } };
    }
    if (request.decider === "manager" && request.actor !== status.claim.manager) {
      return { output: { accepted: false, reason: "not-the-claims-manager" } };
    }
    claimStatus.set(context, {
      claim: status.claim,
      stage: request.approve ? "approved" : "rejected",
      escalatedToFinanceDirector: status.escalatedToFinanceDirector,
      decision: {
        decidedBy: request.decider,
        approved: request.approve,
        actor: request.actor,
        ...(request.comment === undefined ? {} : { comment: request.comment }),
      },
    });
    acceptedDecisions.publish(context, request);
    return { output: { accepted: true } };
  }
}
