import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
} from "@superdurable/dex";
import type {
  ClaimView,
  Decider,
  DecisionRequest,
  ExpenseClaim,
  Outcome,
  ClaimStatus,
} from "./claim.js";
import { claimAttributes } from "./expense-claim-flow.js";
import type { ExpenseClaimFlow } from "./expense-claim-flow.js";

export const flowIdFor = (claimNumber: string): string => `expense-claim-${claimNumber}`;

export type SubmitResult = { readonly accepted: true } | { readonly accepted: false; readonly reason: "claim-number-in-use" };

export type DecisionOutcome =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason:
        | "not-awaiting-this-role"
        | "not-the-claims-manager"
        | "invalid-request"
        | "decision-in-progress-try-again"
        | "claim-not-found";
    };

/** The application boundary: starts the process, triggers each user action, reads state. */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Employee submits a claim. Resubmitting the same claim number attaches to the same claim. */
  public async submitClaim(claim: ExpenseClaim): Promise<SubmitResult> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { accepted: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return { accepted: false, reason: "claim-number-in-use" };
      throw error;
    }
  }

  public decideAsManager(claimNumber: string, managerId: string, outcome: Outcome, comment?: string): Promise<DecisionOutcome> {
    return this.decide(claimNumber, { role: "manager", decidedBy: managerId, outcome, ...(comment === undefined ? {} : { comment }) });
  }

  public decideAsFinanceDirector(claimNumber: string, directorId: string, outcome: Outcome, comment?: string): Promise<DecisionOutcome> {
    return this.decide(claimNumber, { role: "finance-director", decidedBy: directorId, outcome, ...(comment === undefined ? {} : { comment }) });
  }

  /** Current state for employee, manager, or finance director. Undefined when the claim does not exist. */
  public async getClaimState(claimNumber: string): Promise<ClaimView | undefined> {
    const a = claimAttributes;
    try {
      const [status, claim, awaiting, decision, payment] = await this.client.getAttributes(
        flowIdFor(claimNumber), a.claimStatus, a.claimData, a.awaitingDecisionFrom, a.claimDecision, a.payrollPaymentNumber,
      );
      if (status === undefined || claim === undefined) return undefined; // started, first Step not committed yet
      return {
        claim,
        status: status as ClaimStatus,
        ...(awaiting ? { awaitingDecisionFrom: awaiting as Decider } : {}),
        ...(decision ? { decision } : {}),
        ...(payment ? { payrollPaymentNumber: payment } : {}),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  private async decide(claimNumber: string, request: DecisionRequest): Promise<DecisionOutcome> {
    // A concurrent decision holds the lock briefly; retry a few times, after which the
    // winner's state makes this request come back as not accepted.
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.decideClaim, flowIdFor(claimNumber), request);
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError) {
          if (attempt >= 5) return { accepted: false, reason: "decision-in-progress-try-again" };
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          continue;
        }
        // The claim already closed (rejected or paid): the decision cannot count.
        if (error instanceof FlowNotActiveOrNotFoundError) {
          return { accepted: false, reason: (await this.getClaimState(claimNumber)) ? "not-awaiting-this-role" : "claim-not-found" };
        }
        if (error instanceof FlowNotFoundError) return { accepted: false, reason: "claim-not-found" };
        throw error;
      }
    }
  }
}
