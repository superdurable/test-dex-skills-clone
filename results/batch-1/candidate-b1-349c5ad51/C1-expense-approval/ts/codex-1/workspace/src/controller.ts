import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy, RpcLockConflictError, FlowNotActiveOrNotFoundError, FlowClosingError } from '@superdurable/dex';
import { ExpenseClaimFlow, state, type Claim, type Decision } from './expense.js';

/** A trusted application boundary. actor must come from authenticated identity, not user input. */
export async function createController(serverAddress = '127.0.0.1:8801', cacheDirectory = './.dex-cache') {
  const flow = new ExpenseClaimFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  const flowId = (number: string) => `expense-${createHash('sha256').update(number).digest('hex')}`;
  return {
    async startClaim(claim: Claim) {
      if (!claim.claimNumber?.trim() || !claim.employee?.trim() || !claim.manager?.trim() || !claim.financeDirector?.trim() || !claim.description?.trim() || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new TypeError('Invalid claim; amountCents must be positive whole US cents and all fields are required');
      const canonical = JSON.stringify([claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.amountCents, claim.description]);
      const requestId = createHash('sha256').update(canonical).digest('hex');
      const id = flowId(claim.claimNumber);
      const runId = await client.startFlow(flow, id, claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return { flowId: id, runId };
    },
    async decideClaim(claimNumber: string, decision: Decision) {
      for (let attempt = 0; attempt < 10; attempt++) {
        try { return await client.invokeRPC(flow.decideClaim, flowId(claimNumber), decision); }
        catch (error) {
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return { accepted: false, reason: 'Claim is closed or unavailable.' };
          if (!(error instanceof RpcLockConflictError) || attempt === 9) throw error;
          await delay(20 * (attempt + 1));
        }
      }
      throw new Error('Decision could not be submitted');
    },
    async getClaim(claimNumber: string) { const [claim] = await client.getAttributes(flowId(claimNumber), state); return claim; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
