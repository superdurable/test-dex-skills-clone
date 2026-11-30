import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import {
  claimFlowId, digest, effectiveReview, pendingReviewer,
  type ClaimInput, type Decision, type DecisionResult,
} from "./claim.js";
import {
  claimDetails, claimReview, initialClaimAttributes, payrollPaymentNumber,
  type ExpenseClaimFlow,
} from "./expense-claim.js";

export class ForbiddenError extends Error {}

export class ExpenseClaimsController {
  constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
    private readonly financeDirector: string,
  ) {}

  async submitClaim(actor: string, claim: ClaimInput) {
    if (actor !== claim.employee) throw new ForbiddenError();
    await this.client.startFlow(this.flow, claimFlowId(claim.claim_number), undefined, {
      attributes: initialClaimAttributes(claim, this.financeDirector),
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
      requestId: `submit-${digest(JSON.stringify(claim))}`,
    });
    return { claim_number: claim.claim_number };
  }

  async getClaim(actor: string, claimNumber: string) {
    const readStartedAt = Date.now();
    const [claim, storedReview, paymentNumber] = await this.client.getAttributes(
      claimFlowId(claimNumber), claimDetails, claimReview, payrollPaymentNumber,
    );
    if (!claim || !storedReview) throw new Error("The claim is missing its initial state.");
    if (![claim.employee, claim.manager, claim.finance_director].includes(actor)) {
      throw new ForbiddenError();
    }

    const review = effectiveReview(claim, storedReview, readStartedAt);
    const role = pendingReviewer(review);
    return {
      claim_number: claim.claim_number,
      employee: claim.employee,
      manager: claim.manager,
      amount_usd: claim.amount_usd,
      description: claim.description,
      submitted_at: new Date(claim.submitted_at_ms).toISOString(),
      manager_deadline_at: claim.manager_deadline_ms === null
        ? null : new Date(claim.manager_deadline_ms).toISOString(),
      status: paymentNumber === undefined ? review.status : "paid",
      pending_reviewer: role === null ? null : { role, actor: claim[role] },
      decision: "decision" in review ? review.decision : null,
      payment_number: paymentNumber ?? null,
    };
  }

  async submitDecision(
    actor: string,
    claimNumber: string,
    decision: Decision,
    idempotencyKey: string = randomUUID(),
  ): Promise<DecisionResult> {
    const input = { ...decision, actor };
    const flowId = claimFlowId(claimNumber);
    const requestId = `decision-${digest(JSON.stringify([idempotencyKey, input]))}`;

    for (let retry = 0; ; retry++) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.submitDecision, flowId, input, { requestId });
      } catch (error) {
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          // An operator can close a claim Flow. Confirm it exists and the actor may see it.
          await this.getClaim(actor, claimNumber);
          return { accepted: false, reason: "claim_closed" };
        }
        if (!(error instanceof RpcLockConflictError) || retry === 2) throw error;
        await setTimeout(50 * (retry + 1));
      }
    }
  }
}
