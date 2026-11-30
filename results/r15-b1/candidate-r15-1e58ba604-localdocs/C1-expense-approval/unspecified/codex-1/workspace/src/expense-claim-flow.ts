import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait,
  deadEnd, goTo, jsonCodec, rpc, stringCodec, voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  currentStatus, decodeDecisionCommand, parseClaim,
  type Claim, type ClaimState, type DecisionCommand,
} from "./claim.js";
import type { Payroll } from "./payroll.js";

export const claimState = new Attribute("claim-state", jsonCodec<ClaimState>());
export const payrollPaymentNumber = new Attribute("payment-number", stringCodec);

const claimCodec = jsonCodec<Claim>({ typeName: "Claim", decode: parseClaim });

export type DecisionReply =
  | { readonly accepted: true; readonly status: "approved" | "rejected" }
  | { readonly accepted: false; readonly reason: "actor_not_authorized" | "already_decided"
      | "manager_deadline_passed" | "finance_review_not_open" | "claim_not_active" | "review_in_progress" };

// dex:group group-id:review group-label:"Claim review"
// dex:explanation text:"Route approved claims to payroll and open the manager decision window for larger claims."
class RouteClaim implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string { return "RouteClaim"; }

  public execute(context: Context, _input: void): StepDecision {
    const state = claimState.get(context);
    if (state.status === "approved") {
      return goTo(ReimburseClaim, state.claim);
    }
    return goTo(EscalateClaim, undefined);
  }
}

// dex:group group-id:review group-label:"Claim review"
// dex:explanation text:"Transfer the decision to the finance director when the manager window ends."
class EscalateClaim implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string { return "EscalateClaim"; }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [claimState.lock()] };
  }

  public waitFor(context: Context): Wait {
    const deadline = Date.parse(claimState.get(context).manager_deadline!);
    const remaining = Math.max(0, deadline - Date.now());
    return Wait.until(Timer.byDuration(Math.ceil(remaining / 1000) * 1000, "manager-deadline"));
  }

  public execute(context: Context): StepDecision {
    const state = claimState.get(context);
    if (state.status === "pending_manager") {
      claimState.set(context, { ...state, status: "pending_finance_director" });
    }
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Reimbursement"
// dex:explanation text:"Send the approved claim to payroll and record the payment number."
class ReimburseClaim implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public constructor(private readonly payroll: Payroll) {}

  public getStepType(): string { return "ReimburseClaim"; }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 20_000,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: 60_000, totalDurationMs: 6 * 60 * 60 * 1000 },
      executeFailure: ExecuteFailure.proceedTo(ResumePayroll),
    };
  }

  public async execute(context: AsyncContext, claim: Claim): Promise<StepDecision> {
    const receipt = await this.payroll.reimburse(claim, context.cancellationSignal);
    payrollPaymentNumber.set(context, receipt);
    return deadEnd();
  }
}

// dex:group group-id:payroll group-label:"Reimbursement"
// dex:explanation text:"Wait before reopening a payroll retry window after an extended outage."
class ResumePayroll implements Step<Claim> {
  public readonly inputCodec = claimCodec;

  public getStepType(): string { return "ResumePayroll"; }

  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000, "resume-payroll"));
  }

  public execute(_context: Context, claim: Claim): StepDecision {
    return goTo(ReimburseClaim, claim);
  }
}

export class ExpenseClaimFlow implements Flow<void> {
  private readonly routeClaim = new RouteClaim();
  private readonly escalateClaim = new EscalateClaim();
  private readonly reimburseClaim: ReimburseClaim;
  private readonly resumePayroll = new ResumePayroll();

  public constructor(payroll: Payroll) {
    this.reimburseClaim = new ReimburseClaim(payroll);
  }

  public getFlowType(): string { return "ExpenseClaimFlow"; }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.routeClaim).otherSteps(
      this.escalateClaim, this.reimburseClaim, this.resumePayroll,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [claimState, payrollPaymentNumber] };
  }

  @rpc({
    inputCodec: jsonCodec<DecisionCommand>({ typeName: "DecisionCommand", decode: decodeDecisionCommand }),
    outputCodec: jsonCodec<DecisionReply>(),
    lockAttributes: [claimState.lock()],
  })
  public decideClaim(context: Context, input: DecisionCommand): RPCResult<DecisionReply> {
    const state = claimState.get(context);
    const assignedActor = input.source === "manager" ? state.claim.manager : state.finance_director;
    if (input.actor !== assignedActor) {
      return { output: { accepted: false, reason: "actor_not_authorized" } };
    }

    const now = Date.now();
    const status = currentStatus(state, now);
    if (status === "approved" || status === "rejected") {
      if (state.decisionRequestId === input.requestId) {
        return { output: { accepted: true, status } };
      }
      return { output: { accepted: false, reason: "already_decided" } };
    }
    if (input.source === "manager" && status === "pending_finance_director") {
      return { output: { accepted: false, reason: "manager_deadline_passed" } };
    }
    if (input.source === "finance_director" && status === "pending_manager") {
      return { output: { accepted: false, reason: "finance_review_not_open" } };
    }

    const outcome = input.outcome === "approve" ? "approved" : "rejected";
    claimState.set(context, {
      ...state,
      status: outcome,
      decision: {
        actor: input.actor,
        source: input.source,
        outcome: input.outcome,
        ...(input.comment !== undefined ? { comment: input.comment } : {}),
        decided_at: new Date(now).toISOString(),
      },
      decisionRequestId: input.requestId,
    });
    if (outcome === "approved") {
      return {
        output: { accepted: true, status: outcome },
        cancelingSteps: [RouteClaim, EscalateClaim],
        nextSteps: [StepMovement.of(ReimburseClaim, state.claim)],
      };
    }
    return { output: { accepted: true, status: outcome }, cancelingSteps: [RouteClaim, EscalateClaim] };
  }
}
