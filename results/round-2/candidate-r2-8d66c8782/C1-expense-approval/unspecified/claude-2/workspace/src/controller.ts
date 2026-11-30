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
  claimDecision,
  claimDetails,
  claimStatus,
  payrollPaymentNumber,
  pendingDecider,
  type ClaimDecision,
  type ClaimStatus,
  type DecisionOutcome,
  type DecisionRefusal,
  type ExpenseClaim,
  type ExpenseClaimFlow,
  type PendingDecider,
} from "./expense-claim-flow.js";

export interface ClaimView {
  readonly claim: ExpenseClaim;
  /** "registering" only in the instant before the Flow has classified the claim. */
  readonly state: ClaimStatus | "registering";
  /** Who has to decide it now; absent once decided. */
  readonly waitingFor?: PendingDecider;
  /** The decision that counted, with its source (automatic, manager or finance_director). */
  readonly decision?: ClaimDecision;
  /** Present once paid. */
  readonly payrollPaymentNumber?: string;
}

export type SubmitResult = { readonly submitted: true } | { readonly submitted: false; readonly reason: "duplicate_claim_number" };

export type DecisionResponse =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: DecisionRefusal | "claim_not_found" };

const LOCK_RETRIES = 5;

/** Thin boundary: starts the process, triggers every user action, reads state. No business rules. */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  public async submitClaim(claim: ExpenseClaim): Promise<SubmitResult> {
    try {
      await this.client.startFlow(this.flow, flowIdOf(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { submitted: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { submitted: false, reason: "duplicate_claim_number" };
      }
      throw error;
    }
  }

  /** The caller must already be authenticated as `managerId`; the Flow checks it is this claim's manager. */
  public async managerDecides(claimNumber: string, managerId: string, outcome: DecisionOutcome, comment?: string): Promise<DecisionResponse> {
    return this.decide(claimNumber, () =>
      this.client.invokeRPC(this.flow.submitManagerDecision, flowIdOf(claimNumber), { actorId: managerId, outcome, comment }),
    );
  }

  public async financeDirectorDecides(claimNumber: string, directorId: string, outcome: DecisionOutcome, comment?: string): Promise<DecisionResponse> {
    return this.decide(claimNumber, () =>
      this.client.invokeRPC(this.flow.submitFinanceDirectorDecision, flowIdOf(claimNumber), { actorId: directorId, outcome, comment }),
    );
  }

  /** Operator action for an approved claim whose payment gave up after its long retry budget. */
  public async retryPayment(claimNumber: string): Promise<void> {
    try {
      await this.client.invokeRPC(this.flow.retryClaimPayment, flowIdOf(claimNumber));
    } catch (error: unknown) {
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
        throw error;
      }
    }
  }

  /** Current state for the employee, the manager or the finance director. Works after the claim closed. */
  public async getClaim(claimNumber: string): Promise<ClaimView | undefined> {
    try {
      const [claim, status, waitingFor, decision, paymentNumber] = await this.client.getAttributes(
        flowIdOf(claimNumber),
        claimDetails,
        claimStatus,
        pendingDecider,
        claimDecision,
        payrollPaymentNumber,
      );
      if (claim === undefined) {
        return undefined;
      }
      return {
        claim,
        state: (status as ClaimStatus | undefined) ?? "registering",
        waitingFor,
        decision,
        payrollPaymentNumber: paymentNumber,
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
    invoke: () => Promise<{ readonly accepted: boolean; readonly refusal?: DecisionRefusal }>,
  ): Promise<DecisionResponse> {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await invoke();
        return result.accepted ? { accepted: true } : { accepted: false, reason: result.refusal ?? "already_decided" };
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError && attempt < LOCK_RETRIES) {
          // Another decision is being recorded right now. Retry; the second look sees whether it won.
          continue;
        }
        if (error instanceof RpcLockConflictError) {
          return { accepted: false, reason: "already_decided" };
        }
        if (error instanceof FlowNotFoundError) {
          return { accepted: false, reason: "claim_not_found" };
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          // The claim already ended (rejected or paid): the decision was not accepted.
          return { accepted: false, reason: "already_decided" };
        }
        throw error;
      }
    }
  }
}

function flowIdOf(claimNumber: string): string {
  return `expense-claim-${claimNumber}`;
}
