import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow,
  claimDecision,
  claimDetails,
  claimStatus,
  paymentNumber,
  pendingDecider,
  type ClaimDecision,
  type DecideClaimRequest,
  type DecideClaimResult,
  type ExpenseClaim,
} from "./expense-claim-flow.js";

export interface ClaimState {
  readonly claimNumber: string;
  /** "submitted" until the process has taken the claim in, then the Flow's own status. */
  readonly status: "submitted" | "awaiting-decision" | "approved" | "rejected" | "paid";
  /** Who has to decide now; absent once nobody has to. */
  readonly awaitingDecisionFrom?: "manager" | "finance-director";
  /** The decision that counted, and who made it (manager, finance director or automatic). */
  readonly decision?: ClaimDecision;
  /** Payroll payment number, present once paid. */
  readonly payrollPaymentNumber?: string;
  readonly claim?: ExpenseClaim;
}

export type SubmitResult = { readonly submitted: true } | { readonly submitted: false; readonly reason: "claim-number-in-use" };

const flowIdFor = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/**
 * The application boundary. A real HTTP layer would authenticate the caller and
 * pass the verified `actorId`; here the caller supplies it.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Starts the process. Resubmitting the same claim number is idempotent. */
  public async submitClaim(claim: ExpenseClaim): Promise<SubmitResult> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { submitted: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { submitted: false, reason: "claim-number-in-use" };
      }
      throw error;
    }
  }

  /** Manager approves or rejects. */
  public managerDecide(claimNumber: string, managerId: string, outcome: "approved" | "rejected", comment?: string) {
    return this.decide(claimNumber, { role: "manager", actorId: managerId, outcome, comment });
  }

  /** Finance director approves or rejects (only counts after the claim has moved to them). */
  public financeDirectorDecide(claimNumber: string, directorId: string, outcome: "approved" | "rejected", comment?: string) {
    return this.decide(claimNumber, { role: "finance-director", actorId: directorId, outcome, comment });
  }

  private async decide(claimNumber: string, request: DecideClaimRequest): Promise<DecideClaimResult> {
    // A concurrent decider holds the lock; once it commits, a retry gets the real answer.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.decideClaim, flowIdFor(claimNumber), request);
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
          continue;
        }
        // The claim has finished (rejected or paid) or does not exist: nothing left to decide.
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          return { accepted: false, reason: "already-decided" };
        }
        throw error;
      }
    }
    return { accepted: false, reason: "already-decided" };
  }

  /** Current state, for employees, managers and the finance director. Undefined if unknown. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | undefined> {
    try {
      const [status, decider, decision, payment, claim] = await this.client.getAttributes(
        flowIdFor(claimNumber),
        claimStatus,
        pendingDecider,
        claimDecision,
        paymentNumber,
        claimDetails,
      );
      return {
        claimNumber,
        status: (status ?? "submitted") as ClaimState["status"],
        ...(decider === "manager" || decider === "finance-director" ? { awaitingDecisionFrom: decider } : {}),
        ...(decision !== undefined ? { decision } : {}),
        ...(payment !== undefined ? { payrollPaymentNumber: payment } : {}),
        ...(claim !== undefined ? { claim } : {}),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }
}
