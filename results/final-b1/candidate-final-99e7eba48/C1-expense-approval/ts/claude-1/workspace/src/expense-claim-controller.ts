import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowClosingError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  RpcLockConflictError,
} from "@superdurable/dex";
import {
  claimDecision,
  claimDetails,
  claimFlowId,
  claimStatus,
  paymentIssue,
  paymentNumber,
  type Claim,
  type ClaimDecision,
  type ClaimStatus,
  type DecideClaimOutput,
  type DecisionRole,
  type ExpenseClaimFlow,
} from "./expense-claim-flow.js";

export type SubmitResult =
  | { readonly kind: "accepted"; readonly flowId: string }
  | { readonly kind: "already-submitted"; readonly flowId: string }
  | { readonly kind: "invalid"; readonly problem: string };

export type DecisionResult =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason:
        | "NOT_AUTHORIZED"
        | "CLAIM_NOT_FOUND"
        | "NOT_THIS_DECIDERS_TURN"
        | "ALREADY_DECIDED"
        | "DECISION_IN_PROGRESS_RETRY";
    };

export interface ClaimState {
  readonly claim: Claim;
  /** RECEIVED until the claim has been routed; then the Flow's status. */
  readonly status: ClaimStatus | "RECEIVED";
  /** Who must decide now, or undefined when nobody has to. */
  readonly awaitingDecisionFrom?: { readonly role: DecisionRole; readonly person: string };
  readonly decision?: ClaimDecision;
  /** Payroll payment number, once paid. */
  readonly paymentNumber?: string;
  /** Set while payroll could not confirm the payment and the system is retrying. */
  readonly paymentIssue?: string;
}

export interface ControllerConfig {
  readonly financeDirectorId: string;
}

/**
 * Minimal boundary: start a claim, take decisions, read state. The caller identity (`actorId`) is
 * assumed to come from the trusted authentication layer in front of this controller.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
    private readonly config: ControllerConfig,
  ) {}

  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    const problem = validateClaim(claim);
    if (problem !== undefined) {
      return { kind: "invalid", problem };
    }
    const flowId = claimFlowId(claim.claimNumber);
    try {
      await this.client.startFlow(this.flow, flowId, claim, {
        requestId: `submit-${claim.claimNumber}`,
        // Re-submitting the same claim attaches to the existing run.
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(claimDetails, claim)],
      });
      return { kind: "accepted", flowId };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { kind: "already-submitted", flowId };
      }
      throw error;
    }
  }

  /** Approve or reject as the manager or as the finance director. Only one decision per claim counts. */
  public async decideClaim(
    claimNumber: string,
    role: DecisionRole,
    actorId: string,
    approve: boolean,
    comment?: string,
  ): Promise<DecisionResult> {
    const state = await this.getClaimState(claimNumber);
    if (state === undefined) {
      return { accepted: false, reason: "CLAIM_NOT_FOUND" };
    }
    const expectedActor = role === "MANAGER" ? state.claim.manager : this.config.financeDirectorId;
    if (actorId !== expectedActor) {
      return { accepted: false, reason: "NOT_AUTHORIZED" };
    }
    const flowId = claimFlowId(claimNumber);
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const output: DecideClaimOutput = await this.client.invokeRPC(this.flow.decideExpenseClaim, flowId, {
          role,
          actorId,
          approve,
          comment,
        });
        return output.accepted ? { accepted: true } : { accepted: false, reason: output.reason };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          // Another decision or the escalation is committing right now; retry and see its outcome.
          await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          // The Flow closed first, so a decision or a payment already finished the claim.
          return { accepted: false, reason: "ALREADY_DECIDED" };
        }
        if (error instanceof FlowNotFoundError) {
          return { accepted: false, reason: "CLAIM_NOT_FOUND" };
        }
        throw error;
      }
    }
    return { accepted: false, reason: "DECISION_IN_PROGRESS_RETRY" };
  }

  /** Current state, readable at any time, including after the claim is paid or rejected. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | undefined> {
    let values;
    try {
      values = await this.client.getAttributes(
        claimFlowId(claimNumber),
        claimDetails,
        claimStatus,
        claimDecision,
        paymentNumber,
        paymentIssue,
      );
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
    const [claim, status, decision, payment, issue] = values;
    if (claim === undefined) {
      return undefined;
    }
    const awaiting =
      status === "PENDING_MANAGER"
        ? { role: "MANAGER" as const, person: claim.manager }
        : status === "PENDING_FINANCE_DIRECTOR"
          ? { role: "FINANCE_DIRECTOR" as const, person: this.config.financeDirectorId }
          : undefined;
    return {
      claim,
      status: (status as ClaimStatus | undefined) ?? "RECEIVED",
      awaitingDecisionFrom: awaiting,
      decision,
      paymentNumber: payment,
      paymentIssue: issue,
    };
  }
}

function validateClaim(claim: Claim): string | undefined {
  if (!claim.claimNumber || !/^[A-Za-z0-9_-]+$/.test(claim.claimNumber)) return "claimNumber must be letters, digits, - or _";
  if (!claim.employee) return "employee is required";
  if (!claim.manager) return "manager is required";
  if (!Number.isFinite(claim.amountUsd) || claim.amountUsd <= 0) return "amountUsd must be a positive number";
  if (Math.round(claim.amountUsd * 100) / 100 !== claim.amountUsd) return "amountUsd has at most two decimals";
  if (typeof claim.description !== "string" || claim.description === "") return "description is required";
  return undefined;
}
