import { createHash } from "node:crypto";
import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RequestTimeoutError,
  RpcLockConflictError,
  StepExecutionId,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow,
  awaitingDeciderAttribute,
  claimAttribute,
  decisionAttribute,
  paymentNumberAttribute,
  statusAttribute,
  type Claim,
  type ClaimDecision,
  type ClaimStatus,
  type DeciderRole,
  type DecisionResult,
} from "./expense-claim-flow.js";

export interface ClaimState {
  readonly claim: Claim;
  readonly status: ClaimStatus;
  /** Who has to decide right now; undefined once decided. */
  readonly awaitingDecider?: DeciderRole;
  readonly decision?: ClaimDecision;
  /** Present once paid. */
  readonly payrollPaymentNumber?: string;
}

export type SubmitResult = { readonly outcome: "accepted" } | { readonly outcome: "conflict" };
export type DecideResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: string };

const flowIdFor = (claimNumber: string) => `expense-claim-${claimNumber}`;

/**
 * Minimal boundary for the process: start it, trigger every user action, read its state.
 * It supplies facts and identities only; the Flow makes every decision.
 * Authentication belongs to the caller: pass only verified actor IDs.
 */
export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Employee submits a claim. A repeat of the same claim is accepted again; a different claim with the same number conflicts. */
  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    const flowId = flowIdFor(claim.claimNumber);
    const requestId = `submit-${createHash("sha256").update(JSON.stringify(claim)).digest("hex")}`;
    try {
      await this.client.startFlow(this.flow, flowId, claim, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { outcome: "conflict" };
      }
      throw error;
    }
    // Return once the Flow has worked out the first status (automatic approval or manager review).
    try {
      await this.client.waitForStepCompletion(flowId, StepExecutionId.of("ReviewClaim"), { requestTimeoutMs: 10_000 });
    } catch (error: unknown) {
      if (!(error instanceof RequestTimeoutError || error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) {
        throw error;
      }
    }
    return { outcome: "accepted" };
  }

  /** Manager or finance director approves or rejects. Anything but accepted=true means this decision did not count. */
  public async decideClaim(
    claimNumber: string,
    request: { role: DeciderRole; actorId: string; approve: boolean; comment?: string },
  ): Promise<DecideResult> {
    try {
      const result: DecisionResult = await this.client.invokeRPC(this.flow.decideClaim, flowIdFor(claimNumber), request);
      return result.accepted ? { accepted: true } : { accepted: false, reason: result.reason };
    } catch (error: unknown) {
      if (error instanceof RpcLockConflictError) {
        // Another decision is being recorded at this moment; it wins.
        return { accepted: false, reason: "another-decision-in-progress" };
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "claim-already-closed" };
      }
      throw error;
    }
  }

  /** Finance director asks for another payroll attempt after automatic retries were exhausted. */
  public async retryPayment(claimNumber: string, actorId: string): Promise<boolean> {
    try {
      return await this.client.invokeRPC(this.flow.retryClaimPayment, flowIdFor(claimNumber), { actorId });
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return false;
      }
      throw error;
    }
  }

  /** Current state, readable by the employee, the manager, or the finance director. Works after the Flow closes. */
  public async getClaimState(claimNumber: string, viewerId: string, financeDirectorId: string): Promise<ClaimState | undefined> {
    let values;
    try {
      values = await this.client.getAttributes(
        flowIdFor(claimNumber),
        claimAttribute,
        statusAttribute,
        awaitingDeciderAttribute,
        decisionAttribute,
        paymentNumberAttribute,
      );
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
    const [claim, status, awaiting, decision, paymentNumber] = values;
    if (claim === undefined || status === undefined) {
      return undefined; // submitted, first review not committed yet
    }
    if (![claim.employeeId, claim.managerId, financeDirectorId].includes(viewerId)) {
      return undefined; // not visible to this viewer
    }
    return {
      claim,
      status: status as ClaimStatus,
      ...(awaiting ? { awaitingDecider: awaiting as DeciderRole } : {}),
      ...(decision ? { decision } : {}),
      ...(paymentNumber ? { payrollPaymentNumber: paymentNumber } : {}),
    };
  }
}
