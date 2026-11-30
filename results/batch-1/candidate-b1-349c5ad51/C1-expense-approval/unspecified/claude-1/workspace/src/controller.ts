import {
  Client,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  RpcLockConflictError,
  StepExecutionId,
  TimerId,
} from "@superdurable/dex";
import {
  claimState,
  type ClaimRequest,
  type ClaimStatus,
  type Decision,
  type DecisionInput,
  type DecisionOutcome,
  type ExpenseClaimFlow,
  type RetryOutcome,
} from "./expense-claim-flow.js";

export interface ClaimView {
  /** `STARTING` until the first Step has evaluated the claim. */
  readonly status: ClaimStatus | "STARTING";
  /** Employee ID of whoever has to decide now, when a decision is pending. */
  readonly pendingApproverId?: string;
  /** The accepted decision, including whether it came from the manager, the finance director, or automatic approval. */
  readonly decision?: Decision;
  readonly paymentNumber?: string;
  /** Set while payroll could not be reached and finance has to request a retry. */
  readonly paymentIssue?: string;
}

/**
 * The application's trusted boundary for expense claims. It starts the Flow, forwards
 * every user action, and reads state. Authenticating the caller and passing a trusted
 * `approverId` belongs to the HTTP layer in front of it.
 */
export class ExpenseClaimController {
  public constructor(private readonly client: Client, private readonly flow: ExpenseClaimFlow) {}

  /** Submit a claim. The claim number is the Flow ID; repeating a submission is harmless. */
  public async submitClaim(claim: ClaimRequest): Promise<void> {
    await this.client.startFlow(this.flow, claim.claimNumber, claim, {
      requestId: `submit-claim-${claim.claimNumber}`,
      ignoreAlreadyStarted: true,
    });
  }

  public decideAsManager(claimNumber: string, input: DecisionInput): Promise<DecisionOutcome> {
    return this.decide(claimNumber, () => this.client.invokeRPC(this.flow.decideAsManager, claimNumber, input));
  }

  public decideAsFinanceDirector(claimNumber: string, input: DecisionInput): Promise<DecisionOutcome> {
    return this.decide(claimNumber, () => this.client.invokeRPC(this.flow.decideAsFinanceDirector, claimNumber, input));
  }

  /** Finance asks for another payment attempt after payroll stayed down for the whole retry budget. */
  public async requestPaymentRetry(claimNumber: string): Promise<RetryOutcome> {
    try {
      return await this.client.invokeRPC(this.flow.requestPaymentRetry, claimNumber);
    } catch (error: unknown) {
      if (error instanceof RpcLockConflictError) {
        return { accepted: false, message: "The claim is busy; try again." };
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, message: "The claim is closed or does not exist." };
      }
      throw error;
    }
  }

  /** Current state for employees, managers, and the finance director. Works after the claim closed. */
  public async getClaim(claimNumber: string): Promise<ClaimView | undefined> {
    const [status, pending, decision, payment, issue] = await this.client.getAttributes(
      claimNumber,
      claimState.claimStatus,
      claimState.pendingApproverId,
      claimState.acceptedDecision,
      claimState.paymentNumber,
      claimState.paymentIssue,
    ).catch((error: unknown) => {
      if (error instanceof FlowNotActiveOrNotFoundError) return [undefined, undefined, undefined, undefined, undefined] as const;
      throw error;
    });
    if (status === undefined) {
      const known = await this.client.describeFlow(claimNumber).then(() => true, () => false);
      return known ? { status: "STARTING" } : undefined;
    }
    return {
      status: status as ClaimStatus,
      pendingApproverId: pending === undefined || pending === "" ? undefined : pending,
      decision,
      paymentNumber: payment,
      paymentIssue: issue,
    };
  }

  /** Operator/test hook: fires the manager deadline timer now. The business duration stays 3 days. */
  public async skipManagerDeadline(claimNumber: string): Promise<void> {
    await this.client.skipTimer(claimNumber, StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
  }

  private async decide(claimNumber: string, invoke: () => Promise<DecisionOutcome>): Promise<DecisionOutcome> {
    try {
      return await invoke();
    } catch (error: unknown) {
      // Two people deciding at the same moment: the one that loses the lock is told so.
      if (error instanceof RpcLockConflictError) {
        return { accepted: false, reason: "BUSY", message: "Another decision is being recorded for this claim; your decision was not accepted. Reload and try again." };
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return { accepted: false, reason: "CLAIM_CLOSED", message: `Claim ${claimNumber} is closed or does not exist; your decision was not accepted.` };
      }
      throw error;
    }
  }
}
