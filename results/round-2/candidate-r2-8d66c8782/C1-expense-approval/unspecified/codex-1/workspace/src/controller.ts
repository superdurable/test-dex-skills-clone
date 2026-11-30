import { createHash } from 'node:crypto';

import { Client, Registry, Worker, openBlobCache, IdReusePolicy, RpcLockConflictError, FlowNotActiveOrNotFoundError, FlowClosingError } from '@superdurable/dex';
import { ExpenseClaimFlow, claimState, type Claim, type Decision, type Payroll } from './claim.js';
import { setTimeout as sleep } from 'node:timers/promises';

// A real payroll adapter must honor the reference as an idempotency key,
// return the same payment number for repeats, and respect the abort signal.
export const fixedPayroll: Payroll = async (_claim, reference, _signal) => `payment-${reference}`;
export async function startController(serverAddress = '127.0.0.1:8801', cacheDirectory = './.dex-cache', payroll: Payroll = fixedPayroll) {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({directory:cacheDirectory, maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30000}); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, {serverAddress});
  const id = (number: string) => `expense-claim-${createHash("sha256").update(number).digest("hex")}`;
  return {
    async submit(claim: Claim, requestId: string) {
      if (!claim.claimNumber || !claim.employee || !claim.manager || !claim.financeDirector || typeof claim.description !== 'string' || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0 || !requestId) throw new TypeError('Invalid claim or request ID');
      const flowId = id(claim.claimNumber);
      await client.startFlow(flow, flowId, claim, {requestId, ignoreAlreadyStarted:true, idReusePolicy:IdReusePolicy.DISALLOW});
      return flowId;
    },
    async decide(claimNumber: string, decision: Decision): Promise<'accepted'|'not accepted'> {
      for (let attempt=0; attempt<20; attempt++) {
        try { return await client.invokeRPC(flow.decideClaim, id(claimNumber), decision) ? 'accepted' : 'not accepted'; }
        catch (error) {
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return 'not accepted';
          if (!(error instanceof RpcLockConflictError) || attempt === 19) throw error;
          await sleep(50);
        }
      }
      throw new Error('Decision lock unavailable');
    },
    async read(claimNumber: string) { const [state] = await client.getAttributes(id(claimNumber), claimState); return state; },
    client,
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
