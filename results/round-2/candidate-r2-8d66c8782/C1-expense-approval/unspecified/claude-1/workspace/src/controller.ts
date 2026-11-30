import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError } from "@superdurable/dex";
import {
  claimFlowId,
  claimAttribute,
  decisionsAttribute,
  paymentIssueAttribute,
  paymentNumberAttribute,
  pendingDeciderAttribute,
  statusAttribute,
} from "./claim-flow.js";
import type { ClaimDecision, DecideClaimResult, ExpenseClaim, ExpenseClaimFlow } from "./claim-flow.js";

export interface ClaimView {
  readonly claim?: ExpenseClaim;
  /** awaiting-manager | awaiting-finance-director | approved | rejected | paid (absent until the Flow's first Step ran). */
  readonly status?: string;
  /** "manager", "financeDirector", or undefined when nobody has to decide. */
  readonly pendingDecider?: string;
  readonly decisions: readonly ClaimDecision[];
  readonly payrollPaymentNumber?: string;
  readonly paymentIssue?: string;
}

/**
 * Minimal controller. Each method is one user action or read. Wire these to HTTP
 * handlers at the trusted boundary, where the caller's identity is authenticated.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Employee submits a claim. Safe to repeat: the same claim number never starts a second run. */
  public async submitClaim(claim: ExpenseClaim): Promise<{ flowId: string }> {
    const flowId = claimFlowId(claim.claimNumber);
    try {
      await this.client.startFlow(this.flow, flowId, claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    return { flowId };
  }

  /** Manager approves or rejects. */
  public decideAsManager(claimNumber: string, manager: string, approve: boolean, comment?: string): Promise<DecideClaimResult> {
    return this.decide(claimNumber, { source: "manager", decidedBy: manager, approve, comment });
  }

  /** Finance director approves or rejects. */
  public decideAsFinanceDirector(claimNumber: string, director: string, approve: boolean, comment?: string): Promise<DecideClaimResult> {
    return this.decide(claimNumber, { source: "financeDirector", decidedBy: director, approve, comment });
  }

  /** Operator action after payroll kept failing past the retry budget. */
  public async retryPayment(claimNumber: string): Promise<void> {
    await this.client.invokeRPC(this.flow.requestPaymentRetry, claimFlowId(claimNumber));
  }

  /** Current state for employees, managers, and the finance director. Works for open and closed claims. */
  public async getClaim(claimNumber: string): Promise<ClaimView> {
    const [claim, status, pending, decisions, payment, issue] = await this.client.getAttributes(
      claimFlowId(claimNumber),
      claimAttribute,
      statusAttribute,
      pendingDeciderAttribute,
      decisionsAttribute,
      paymentNumberAttribute,
      paymentIssueAttribute,
    );
    return {
      claim,
      status,
      pendingDecider: pending || undefined,
      decisions: decisions ?? [],
      payrollPaymentNumber: payment,
      paymentIssue: issue,
    };
  }

  private async decide(claimNumber: string, input: Parameters<ExpenseClaimFlow["decideClaim"]>[1]): Promise<DecideClaimResult> {
    // Another decision or the deadline may hold the status lock for an instant.
    // Retry briefly; the next attempt then sees the settled status.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.decideClaim, claimFlowId(claimNumber), input);
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          return { accepted: false, reason: "claim is closed or does not exist" };
        }
        if (!(error instanceof RpcLockConflictError)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
    return { accepted: false, reason: "claim is being updated by someone else; try again" };
  }
}
