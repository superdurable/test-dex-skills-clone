import { createHash } from 'node:crypto';
import { Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { setTimeout as delay } from 'node:timers/promises';
import { claimState, ExpenseClaimFlow, type Claim, type Decision, type Payroll } from './claim.js';

// Replace only this function with a payroll adapter that honors the same reference.
export const fixedPayroll: Payroll = async (_claim, reference, _signal) => `PAY-${reference}`;
export async function createController(address = '127.0.0.1:8801', payroll: Payroll = fixedPayroll) {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 100_000_000 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  const client = new Client(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  const id = (number: string) => `expense-${createHash('sha256').update(number).digest('hex')}`;
  return {
    async start(claim: Claim) {
      if (![claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.description].every(x => typeof x === 'string' && x.trim()) || !Number.isSafeInteger(claim.amountCents) || claim.amountCents <= 0) throw new TypeError('Claim fields must be nonempty and amountCents must be a positive integer');
      const canonical = JSON.stringify([claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.amountCents, claim.description]);
      const requestId = createHash('sha256').update(canonical).digest('hex');
      const flowId = id(claim.claimNumber);
      const runId = await client.startFlow(flow, flowId, claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return { flowId, runId };
    },
    async decide(claimNumber: string, decision: Decision, requestId: string) {
      if (!requestId || !['manager', 'finance_director'].includes(decision.source) || !['approved', 'rejected'].includes(decision.outcome) || typeof decision.actor !== 'string' || (decision.comment !== undefined && typeof decision.comment !== 'string')) throw new TypeError('Invalid decision');
      for (let attempt = 0; ; attempt++) {
        try { return await client.invokeRPCWithOptions(flow.decideClaim, id(claimNumber), decision, { requestId }); }
        catch (error) {
          if (error instanceof RpcLockConflictError && attempt < 20) { await delay(25); continue; }
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return { accepted: false, reason: 'Claim is closed or unavailable' };
          throw error;
        }
      }
    },
    async read(claimNumber: string) { const [result] = await client.getAttributes(id(claimNumber), claimState); return result; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
