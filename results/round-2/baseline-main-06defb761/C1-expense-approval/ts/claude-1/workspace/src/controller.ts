import {
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import {
  claimAttribute,
  decisionsAttribute,
  paymentNumberAttribute,
  statusAttribute,
  type Claim,
  type ClaimStatus,
  type DecisionRecord,
  type DecisionRequest,
  type ExpenseClaimFlow,
} from "./expense-claim-flow.js";

export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  /** Who has to decide now; undefined once decided. */
  readonly awaitingDecisionFrom?: "manager" | "finance-director";
  readonly decisions: readonly DecisionRecord[];
  /** Payroll payment number, once paid. */
  readonly paymentNumber?: string;
}

export type SubmitResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };
export type DecideResult =
  | { readonly accepted: true; readonly status: ClaimStatus }
  | { readonly accepted: false; readonly reason: string };

const flowIdFor = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/** Minimal application boundary. Authenticate callers and check their role before calling it. */
export class ExpenseClaimController {
  public constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}

  /** Employee submits a claim. Resubmitting the same claim number is a no-op. */
  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    if (!claim.claimNumber || !claim.employee || !claim.manager) return { ok: false, reason: "missing-field" };
    if (!Number.isFinite(claim.amountUsd) || claim.amountUsd <= 0 || Math.abs(claim.amountUsd * 100 - Math.round(claim.amountUsd * 100)) > 1e-6) {
      return { ok: false, reason: "invalid-amount" };
    }
    try {
      await this.client.startFlow(this.flow, flowIdFor(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { ok: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return { ok: false, reason: "claim-number-in-use" };
      throw error;
    }
  }

  /** Manager or finance director approves or rejects. Concurrent decisions: only one is accepted. */
  public async decideClaim(claimNumber: string, request: DecisionRequest): Promise<DecideResult> {
    const flowId = flowIdFor(claimNumber);
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.client.invokeRPC(this.flow.submitClaimDecision, flowId, request);
        return result.accepted ? { accepted: true, status: result.status } : { accepted: false, reason: result.reason };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError && attempt < 10) {
          await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
          continue;
        }
        if (error instanceof RpcLockConflictError) return { accepted: false, reason: "busy-try-again" };
        // The claim is closed (paid or rejected) or never existed.
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
          return { accepted: false, reason: (await this.getClaimState(claimNumber)) ? "claim-already-decided" : "unknown-claim" };
        }
        throw error;
      }
    }
  }

  /** Current state, readable by anyone, including after the claim is closed. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | undefined> {
    try {
      const [claim, status, decisions, paymentNumber] = await this.client.getAttributes(
        flowIdFor(claimNumber), claimAttribute, statusAttribute, decisionsAttribute, paymentNumberAttribute,
      );
      if (!claim || !status) return undefined; // accepted but not yet classified
      const awaiting =
        status === "pending-manager" ? "manager" : status === "pending-finance-director" ? "finance-director" : undefined;
      return {
        claim, status: status as ClaimStatus, decisions: decisions ?? [],
        ...(awaiting ? { awaitingDecisionFrom: awaiting } : {}),
        ...(paymentNumber ? { paymentNumber } : {}),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}
