import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy, RpcLockConflictError, FlowNotActiveOrNotFoundError, FlowClosingError } from '@superdurable/dex';
import { ExpenseClaimFlow, claimState, type Claim, type Decision, type Payroll } from './expense.js';

export async function createController(serverAddress = 'localhost:50051', payroll?: Payroll) {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  const id = (claimNumber: string) => `expense-${createHash("sha256").update(claimNumber).digest("hex")}`;
  return {
    async start(claim: Claim) {
      if (typeof claim.claimNumber !== "string" || !claim.claimNumber || typeof claim.employee !== "string" || !claim.employee || typeof claim.manager !== "string" || !claim.manager || typeof claim.description !== 'string' || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new Error('Invalid claim; amountCents must be a positive integer');
      const canonical = JSON.stringify([claim.claimNumber, claim.employee, claim.manager, claim.amountCents, claim.description]);
      const requestId = createHash('sha256').update(canonical).digest('hex');
      const flowId = id(claim.claimNumber);
      const runId = await client.startFlow(flow, flowId, claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return { flowId, runId };
    },
    async decide(claimNumber: string, decision: Decision) {
      // Lock conflicts mean another writer is in progress; retry until admission can be evaluated.
      for (;;) {
        try { return await client.invokeRPC(flow.submitDecision, id(claimNumber), decision); }
        catch (error) {
          if (error instanceof RpcLockConflictError) { await new Promise(resolve => setTimeout(resolve, 50)); continue; }
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return { accepted: false, reason: 'Claim is closed or unavailable' };
          throw error;
        }
      }
    },
    async read(claimNumber: string) { const [value] = await client.getAttributes(id(claimNumber), claimState); return value; },
    client,
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
