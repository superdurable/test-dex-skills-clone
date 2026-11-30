import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache,
  RpcLockConflictError, FlowNotFoundError, FlowNotActiveOrNotFoundError,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow, claimAttributes, initialRecord, viewOf,
  type Claim, type ClaimView, type DecisionRequest, type DecisionResult,
} from "./claim-flow.js";
import { PayrollClient } from "./payroll.js";

export async function startApplication(serverAddress: string, payrollUrl: string) {
  const flow = new ExpenseClaimFlow(new PayrollClient(payrollUrl));
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "expense-blobs-")), maxBytes: 256 << 20 });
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
  const flowId = (claimNumber: string) => `expense-claim-${claimNumber}`;

  return {
    /** Submits a claim; the claim number is the identity, so a repeated submission is the same claim. */
    async submit(claim: Claim): Promise<void> {
      try {
        await client.startFlow(flow, flowId(claim.claimNumber), claim, {
          requestId: `submit-${claim.claimNumber}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(claimAttributes.claimAttribute, initialRecord(claim))],
        });
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) return;
        throw error;
      }
    },

    async decide(claimNumber: string, request: DecisionRequest): Promise<DecisionResult> {
      const requestId = `decide-${claimNumber}-${request.role}-${crypto.randomUUID()}`;
      for (let attempt = 0; ; attempt++) {
        try {
          return await client.invokeRPCWithOptions(flow.decideClaim, flowId(claimNumber), request, { requestId });
        } catch (error) {
          // Another decision holds the lock right now; asking again gets the settled answer.
          if (error instanceof RpcLockConflictError && attempt < 8) {
            await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
            continue;
          }
          throw error;
        }
      }
    },

    async get(claimNumber: string): Promise<ClaimView | undefined> {
      try {
        const [record, payment, paymentError] = await client.getAttributes(
          flowId(claimNumber), claimAttributes.claimAttribute, claimAttributes.paymentNumberAttribute,
          claimAttributes.paymentErrorAttribute,
        );
        return record ? viewOf(record, payment || undefined, paymentError || undefined) : undefined;
      } catch (error) {
        if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
        throw error;
      }
    },

    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
