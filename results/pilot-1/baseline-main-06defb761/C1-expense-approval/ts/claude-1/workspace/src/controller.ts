import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowClosingError,
  FlowNotFoundError,
  IdReusePolicy,
  StepExecutionId,
  Registry,
  RpcLockConflictError,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import { ExpenseClaimFlow, claimStatus } from "./expense-claim-flow.js";
import type { Claim, ClaimStatus, Decider, DecisionOutcome, DecisionRejectionReason } from "./model.js";
import { fixedPayrollService, type PayrollService } from "./services.js";

const flowIdOf = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/** Same claim content gives the same request ID, so a retried submission is idempotent. */
const startRequestIdOf = (claim: Claim): string =>
  `submit-${claim.claimNumber}-${createHash("sha256").update(JSON.stringify(claim)).digest("hex").slice(0, 16)}`;

export type SubmitResult = "accepted" | "claim-number-already-used";

export type DecisionResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: DecisionRejectionReason | "unknown-claim" };

/** Starts Dex and exposes every user action and the state read. */
export class ExpenseClaimController {
  private constructor(
    private readonly flow: ExpenseClaimFlow,
    private readonly client: Client,
    private readonly stopDex: () => Promise<void>,
  ) {}

  public static async start(options: {
    serverAddress: string;
    blobCacheDirectory: string;
    payroll?: PayrollService;
  }): Promise<ExpenseClaimController> {
    const flow = new ExpenseClaimFlow(options.payroll ?? fixedPayrollService);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
    const stop = async (): Promise<void> => {
      await worker.close();
      await client.close();
      blobCache.close();
    };
    return new ExpenseClaimController(flow, client, stop);
  }

  public stop(): Promise<void> {
    return this.stopDex();
  }

  /** Employee action: submit a claim. */
  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    try {
      await this.client.startFlow(this.flow, flowIdOf(claim.claimNumber), claim, {
        requestId: startRequestIdOf(claim),
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return "claim-number-already-used";
      }
      throw error;
    }
    // Promise: once "accepted" is returned the claim's state can be read.
    try {
      await this.client.waitForStepCompletion(flowIdOf(claim.claimNumber), StepExecutionId.of("RegisterClaim"), {
        requestTimeoutMs: 15_000,
      });
    } catch (error: unknown) {
      // The Flow may already have moved on and closed; its retained state is readable either way.
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
        throw error;
      }
    }
    return "accepted";
  }

  /** Manager action: approve or reject. */
  public decideAsManager(claimNumber: string, managerId: string, approve: boolean, comment?: string): Promise<DecisionResult> {
    return this.decide(claimNumber, "manager", managerId, approve, comment);
  }

  /** Finance director action: approve or reject. */
  public decideAsFinanceDirector(claimNumber: string, directorId: string, approve: boolean, comment?: string): Promise<DecisionResult> {
    return this.decide(claimNumber, "finance-director", directorId, approve, comment);
  }

  /** Read for employees, managers, and the finance director. Undefined when the claim does not exist. */
  public async getClaimStatus(claimNumber: string): Promise<ClaimStatus | undefined> {
    try {
      const [status] = await this.client.getAttributes(flowIdOf(claimNumber), claimStatus);
      return status;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  private async decide(
    claimNumber: string,
    decider: Decider,
    actor: string,
    approve: boolean,
    comment: string | undefined,
  ): Promise<DecisionResult> {
    const request = { decider, actor, approve, ...(comment === undefined ? {} : { comment }) };
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome: DecisionOutcome = await this.client.invokeRPC(this.flow.submitDecision, flowIdOf(claimNumber), request);
        return outcome.accepted ? { accepted: true } : { accepted: false, reason: outcome.reason ?? "already-decided" };
      } catch (error: unknown) {
        // Another decision or the deadline move holds the status lock right now: retry briefly, then
        // the next call sees the committed state and answers definitively.
        if (error instanceof RpcLockConflictError && attempt < 5) {
          await sleep(100 * attempt);
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const status = await this.getClaimStatus(claimNumber);
          return { accepted: false, reason: status === undefined ? "unknown-claim" : "already-decided" };
        }
        throw error;
      }
    }
  }
}
