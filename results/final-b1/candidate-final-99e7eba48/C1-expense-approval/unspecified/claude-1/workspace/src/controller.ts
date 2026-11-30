import { createHash } from "node:crypto";

import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  RpcLockConflictError,
} from "@superdurable/dex";

import {
  claimDetails,
  claimStatus,
  awaitingDecisionFrom,
  decisionRecord,
  paymentNumber,
  paymentStalledNote,
  type Claim,
  type ClaimStatus,
  type DecisionOutcome,
  type DecisionRecord,
  type DecisionRejectionReason,
  type DeciderRole,
  type ExpenseClaimFlow,
} from "./expense-claim-flow.js";

export type SubmitResult =
  | { readonly outcome: "submitted"; readonly flowId: string }
  | { readonly outcome: "claim-number-conflict"; readonly flowId: string };

export type DecisionOutcomeResult =
  | { readonly outcome: "accepted" }
  | { readonly outcome: "not-accepted"; readonly reason: DecisionRejectionReason | "CLAIM_CLOSED" }
  | { readonly outcome: "claim-not-found" }
  | { readonly outcome: "busy" };

/** What employees, managers, and the finance director see. */
export interface ClaimState {
  readonly claim: Claim | undefined;
  /** RECEIVED until the Flow has evaluated the claim, then the Flow's own status. */
  readonly status: ClaimStatus | "RECEIVED";
  /** "manager" or "finance_director" while a decision is needed, otherwise undefined. */
  readonly awaitingDecisionFrom: DeciderRole | undefined;
  readonly decision: DecisionRecord | undefined;
  /** Payroll payment number, present only once the claim is paid. */
  readonly paymentNumber: string | undefined;
  /** Present while automatic payment retries have stopped and a retry request is awaited. */
  readonly paymentNote: string | undefined;
}

const LOCK_CONFLICT_ATTEMPTS = 5;

export const flowIdForClaim = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/**
 * Minimal application boundary. Authentication happens before these methods are called; the
 * Flow enforces who may decide at each stage.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Employee action: submit a claim. */
  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    const flowId = flowIdForClaim(claim.claimNumber);
    // The request ID covers the whole claim, so a retried submit attaches to the same start,
    // while a different claim that reuses the number is a conflict.
    const digest = createHash("sha256").update(JSON.stringify(claim)).digest("hex").slice(0, 16);
    try {
      await this.client.startFlow(this.flow, flowId, claim, {
        requestId: `submit-claim-${claim.claimNumber}-${digest}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(claimDetails, claim)],
      });
      return { outcome: "submitted", flowId };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { outcome: "claim-number-conflict", flowId };
      }
      throw error;
    }
  }

  /** Manager action: approve or reject. */
  public decideAsManager(claimNumber: string, manager: string, outcome: DecisionOutcome, comment?: string) {
    return this.decide(claimNumber, { role: "manager", decider: manager, outcome, comment });
  }

  /** Finance director action: approve or reject. */
  public decideAsFinanceDirector(claimNumber: string, director: string, outcome: DecisionOutcome, comment?: string) {
    return this.decide(claimNumber, { role: "finance_director", decider: director, outcome, comment });
  }

  /** Finance action: request another payroll attempt after automatic retries stopped. */
  public async retryStalledReimbursement(claimNumber: string): Promise<boolean> {
    try {
      return await this.client.invokeRPC(this.flow.retryStalledReimbursement, flowIdForClaim(claimNumber));
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return false;
      }
      throw error;
    }
  }

  /** Read action for everyone: current state of a claim. Undefined when the claim does not exist. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | undefined> {
    try {
      const [status, awaiting, claim, decision, payment, note] = await this.client.getAttributes(
        flowIdForClaim(claimNumber),
        claimStatus,
        awaitingDecisionFrom,
        claimDetails,
        decisionRecord,
        paymentNumber,
        paymentStalledNote,
      );
      return {
        claim,
        status: (status as ClaimStatus | undefined) ?? "RECEIVED",
        awaitingDecisionFrom: awaiting ? (awaiting as DeciderRole) : undefined,
        decision,
        paymentNumber: payment,
        paymentNote: note ? note : undefined,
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
    request: { role: DeciderRole; decider: string; outcome: DecisionOutcome; comment?: string },
  ): Promise<DecisionOutcomeResult> {
    const flowId = flowIdForClaim(claimNumber);
    // A simultaneous decision holds the claim's lock for a moment; the call is safe to repeat
    // because a second admission is refused by the Flow.
    for (let attempt = 1; attempt <= LOCK_CONFLICT_ATTEMPTS; attempt++) {
      try {
        const result = await this.client.invokeRPC(this.flow.decideClaim, flowId, request);
        return result.accepted
          ? { outcome: "accepted" }
          : { outcome: "not-accepted", reason: result.reason ?? "NOT_AWAITING_DECISION" };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
          continue;
        }
        if (error instanceof FlowNotFoundError) {
          return { outcome: "claim-not-found" };
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          // The claim closed (decided, paid, or rejected) before this call arrived.
          return (await this.getClaimState(claimNumber)) === undefined
            ? { outcome: "claim-not-found" }
            : { outcome: "not-accepted", reason: "CLAIM_CLOSED" };
        }
        throw error;
      }
    }
    return { outcome: "busy" };
  }
}
