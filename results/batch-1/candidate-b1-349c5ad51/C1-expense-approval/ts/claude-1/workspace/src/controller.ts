import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
  StepExecutionId,
} from "@superdurable/dex";

import {
  claimAttribute,
  decisionAttribute,
  deciderAttribute,
  paymentNumberAttribute,
  statusAttribute,
  type ClaimDecision,
  type ClaimStatus,
  type Decider,
  type DecisionOutcome,
  type ExpenseClaim,
  type ExpenseClaimFlow,
} from "./expense-claim-flow.js";

export interface ClaimState {
  readonly claim: ExpenseClaim;
  readonly status: ClaimStatus;
  /** Who has to decide now: the manager, the finance director, or nobody. */
  readonly awaitingDecisionFrom: Decider;
  /** The decision that counted, including whether it came from the manager or the finance director. */
  readonly decision?: ClaimDecision;
  /** Present once the claim is paid. */
  readonly payrollPaymentNumber?: string;
}

export class DuplicateClaimError extends Error {}

export const claimFlowId = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/**
 * Minimal application boundary: starts the process, triggers every user action, and reads its state.
 * Callers must already be authenticated; the HTTP layer would map the caller to `actorId`.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Employee submits a claim. Resolves once the Flow has computed the initial status. */
  public async submitClaim(claim: ExpenseClaim): Promise<ClaimState> {
    const flowId = claimFlowId(claim.claimNumber);
    try {
      await this.client.startFlow(this.flow, flowId, claim, {
        requestId: `start-${flowId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new DuplicateClaimError(`Claim ${claim.claimNumber} already exists.`);
      }
      throw error;
    }
    await this.client.waitForStepCompletion(flowId, StepExecutionId.of("EvaluateClaim"), {
      requestTimeoutMs: 30_000,
    });
    const state = await this.getClaimState(claim.claimNumber);
    if (state === undefined) {
      throw new Error(`Claim ${claim.claimNumber} vanished after start.`);
    }
    return state;
  }

  public approveOrRejectAsManager(
    claimNumber: string,
    managerId: string,
    approved: boolean,
    comment?: string,
  ): Promise<DecisionOutcome> {
    return this.decide(claimNumber, () => this.flow.submitManagerDecision, { actorId: managerId, approved, comment });
  }

  public approveOrRejectAsFinanceDirector(
    claimNumber: string,
    financeDirectorId: string,
    approved: boolean,
    comment?: string,
  ): Promise<DecisionOutcome> {
    return this.decide(claimNumber, () => this.flow.submitFinanceDirectorDecision, {
      actorId: financeDirectorId,
      approved,
      comment,
    });
  }

  /** Current state for the employee, manager, or finance director. Undefined for an unknown claim. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | undefined> {
    try {
      const [claim, status, decider, decision, payment] = await this.client.getAttributes(
        claimFlowId(claimNumber),
        claimAttribute,
        statusAttribute,
        deciderAttribute,
        decisionAttribute,
        paymentNumberAttribute,
      );
      if (claim === undefined || status === undefined) {
        return undefined;
      }
      return {
        claim,
        status: status as ClaimStatus,
        awaitingDecisionFrom: (decider ?? "none") as Decider,
        decision,
        payrollPaymentNumber: payment,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  private async decide(
    claimNumber: string,
    rpc: () => ExpenseClaimFlow["submitManagerDecision"],
    request: { actorId: string; approved: boolean; comment?: string },
  ): Promise<DecisionOutcome> {
    const flowId = claimFlowId(claimNumber);
    // A held lock means another decision is being committed right now. Retry briefly;
    // the retry then sees that decision and is told it was not accepted.
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        return await this.client.invokeRPC(rpc(), flowId, request);
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          continue;
        }
        if (error instanceof FlowNotFoundError) {
          return { accepted: false, reason: `Claim ${claimNumber} does not exist.` };
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          return { accepted: false, reason: "The claim is already closed; the decision was not accepted." };
        }
        throw error;
      }
    }
    return { accepted: false, reason: "A concurrent decision is being recorded; the decision was not accepted." };
  }
}
