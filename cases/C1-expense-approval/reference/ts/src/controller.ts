/** A minimal controller: submit a claim, approve or reject it, and read its state. */

import {
  Client,
  FlowAlreadyStartedError,
  Registry,
  RpcLockConflictError,
  WorkerInvocationError,
  openBlobCache,
} from "@superdurable/dex";

import {
  CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE,
  ExpenseClaimFlow,
  claimStatus,
  decisionComment,
  paymentNumber,
  type ClaimDecisionRequest,
  type ExpenseClaim,
} from "./expense-claim-flow.js";
import { FakePayrollService } from "./payroll-service.js";

export interface ClaimState {
  readonly status: string | undefined;
  readonly paymentNumber: string | undefined;
  readonly comment: string | undefined;
}

export class ExpenseClaimController {
  public constructor(
    private readonly client: Client,
    private readonly flow: ExpenseClaimFlow,
  ) {}

  /** Starts one run per claim number; a repeated submit of the same claim starts nothing new. */
  public async submitClaim(claim: ExpenseClaim): Promise<string> {
    const flowId = claimFlowId(claim.claimNumber);
    try {
      await this.client.startFlow(this.flow, flowId, claim);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns false when the decision was not accepted, for example because another one counted first. */
  public async decideClaim(claimNumber: string, approve: boolean, request: ClaimDecisionRequest): Promise<boolean> {
    const rpc = approve ? this.flow.approveClaim : this.flow.rejectClaim;
    try {
      await this.client.invokeRPC(rpc, claimFlowId(claimNumber), request);
      return true;
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        return false;
      }
      if (error instanceof WorkerInvocationError && error.workerErrorType === CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE) {
        return false;
      }
      throw error;
    }
  }

  public async readClaim(claimNumber: string): Promise<ClaimState> {
    const [status, issued, comment] = await this.client.getAttributes(
      claimFlowId(claimNumber),
      claimStatus,
      paymentNumber,
      decisionComment,
    );
    return { status, paymentNumber: issued, comment };
  }
}

export function claimFlowId(claimNumber: string): string {
  return `expense-claim-${claimNumber}`;
}

export function newExpenseClaimController(serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801"): ExpenseClaimController {
  const flow = new ExpenseClaimFlow(new FakePayrollService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/expense-claims", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new ExpenseClaimController(client, flow);
}
