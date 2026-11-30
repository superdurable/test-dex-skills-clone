import { createHash } from "node:crypto";
import {
  Client,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  Registry,
  RpcLockConflictError,
  Worker,
  IdReusePolicy,
  openBlobCache,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow,
  claimAttributes,
  type Claim,
  type ClaimStatus,
  type DecisionOutcome,
  type DecisionRecord,
  type DeciderRole,
} from "./expense-claim-flow.js";
import { fixedPayrollService, type PayrollService } from "./payroll.js";

export interface ClaimState {
  readonly claimNumber: string;
  readonly status: ClaimStatus;
  /** Who has to decide right now; null once nobody has to. */
  readonly awaitingDecisionFrom: "manager" | "finance_director" | null;
  readonly decision: DecisionRecord | null;
  /** Set once the claim is paid. */
  readonly payrollPaymentNumber: string | null;
  readonly claim: Claim;
}

export type SubmitResult = { readonly started: true } | { readonly started: false; readonly reason: string };

export interface ControllerOptions {
  readonly serverAddress?: string;
  readonly financeDirector?: string;
  readonly managerDeadlineMs?: number;
  readonly payroll?: PayrollService;
  readonly blobCacheDirectory?: string;
}

const flowIdFor = (claimNumber: string): string => `expense-claim-${claimNumber}`;

/**
 * Minimal application boundary: starts claims, takes decisions, reads state.
 * Actor permissions are enforced here (the trusted boundary), never by the caller's own claim.
 */
export class ExpenseClaimController {
  private constructor(
    private readonly flow: ExpenseClaimFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly closeCache: () => void,
    private readonly financeDirector: string,
  ) {}

  public static async start(options: ControllerOptions = {}): Promise<ExpenseClaimController> {
    const serverAddress = options.serverAddress ?? "127.0.0.1:8801";
    const flow = new ExpenseClaimFlow(options.payroll ?? fixedPayrollService, options.managerDeadlineMs);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: options.blobCacheDirectory ?? ".blob-cache", maxBytes: 1 << 28 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new ExpenseClaimController(flow, client, worker, () => blobCache.close(), options.financeDirector ?? "finance-director");
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeCache();
  }

  /** Employee action: submit a claim. Resubmitting the identical claim is safe; a different claim with a used number is refused. */
  public async submitClaim(claim: Claim): Promise<SubmitResult> {
    const fingerprint = createHash("sha256").update(JSON.stringify(claim)).digest("hex").slice(0, 16);
    try {
      await this.client.startFlow(this.flow, flowIdFor(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}-${fingerprint}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { started: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { started: false, reason: `claim number ${claim.claimNumber} is already used by a different claim` };
      }
      throw error;
    }
  }

  /** Manager action: approve or reject, with an optional comment. */
  public decideAsManager(claimNumber: string, manager: string, approve: boolean, comment?: string): Promise<DecisionOutcome> {
    return this.decide(claimNumber, { actor: manager, role: "manager", approve, comment });
  }

  /** Finance director action: approve or reject, with an optional comment. */
  public decideAsFinanceDirector(claimNumber: string, actor: string, approve: boolean, comment?: string): Promise<DecisionOutcome> {
    if (actor !== this.financeDirector) {
      return Promise.resolve({ accepted: false, reason: "actor is not the finance director" });
    }
    return this.decide(claimNumber, { actor, role: "finance_director", approve, comment });
  }

  private async decide(
    claimNumber: string,
    input: { actor: string; role: DeciderRole; approve: boolean; comment?: string },
  ): Promise<DecisionOutcome> {
    try {
      return await this.client.invokeRPC(this.flow.submitDecision, flowIdFor(claimNumber), input);
    } catch (error: unknown) {
      if (error instanceof RpcLockConflictError) {
        // Someone else's decision (or the escalation) is being recorded right now; ours was not applied.
        return { accepted: false, reason: "another decision was being recorded at the same moment; check the claim state" };
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError || error instanceof FlowNotFoundError) {
        return { accepted: false, reason: "claim is already closed or does not exist; check the claim state" };
      }
      throw error;
    }
  }

  /** Read the current state; works for open and closed claims. Returns null for an unknown claim. */
  public async getClaimState(claimNumber: string): Promise<ClaimState | null> {
    const { claim, claimStatus, decision, payrollPaymentNumber } = claimAttributes;
    let values;
    try {
      values = await this.client.getAttributes(flowIdFor(claimNumber), claim, claimStatus, decision, payrollPaymentNumber);
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return null;
      }
      throw error;
    }
    const [storedClaim, status, storedDecision, paymentNumber] = values;
    if (storedClaim === undefined || status === undefined) {
      return null; // accepted but the first Step has not committed yet
    }
    const typedStatus = status as ClaimStatus;
    return {
      claimNumber,
      claim: storedClaim,
      status: typedStatus,
      awaitingDecisionFrom:
        typedStatus === "AWAITING_MANAGER" ? "manager" : typedStatus === "AWAITING_FINANCE_DIRECTOR" ? "finance_director" : null,
      decision: storedDecision ?? null,
      payrollPaymentNumber: paymentNumber ?? null,
    };
  }
}
