import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, RpcLockConflictError } from '@superdurable/dex';
import { ExpenseClaimFlow, claimState, type Claim, type Decision, type Payroll } from './expense-claim.js';

// A fixed stand-in: the real payroll API must persistently deduplicate by reference.
export const fixedPayroll: Payroll = { async pay(_claim, reference) { return `PAY-${createHash('sha256').update(reference).digest('hex').slice(0, 16)}`; } };
const flowId = (number: string) => `expense-claim-${createHash("sha256").update(number).digest("hex")}`;
function validateClaim(c: Claim): void {
  if (![c.claimNumber, c.employee, c.manager, c.financeDirector, c.description].every(x => typeof x === 'string' && x.trim().length > 0) || !Number.isSafeInteger(c.amountCents) || c.amountCents <= 0) throw new TypeError('Claim fields must be nonempty and amountCents must be a positive integer');
}
export async function createController(address = '127.0.0.1:8801', payroll: Payroll = fixedPayroll) {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress: address });
  return {
    async start(claim: Claim) {
      validateClaim(claim);
      const canonical = JSON.stringify([claim.claimNumber, claim.employee, claim.manager, claim.financeDirector, claim.amountCents, claim.description]);
      const requestId = createHash('sha256').update(canonical).digest('hex');
      try { await client.startFlow(flow, flowId(claim.claimNumber), claim, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }); }
      catch (error) { if (error instanceof FlowAlreadyStartedError) throw new Error('Claim number already belongs to a different submission', { cause: error }); throw error; }
      return flowId(claim.claimNumber);
    },
    async decide(claimNumber: string, decision: Decision, requestId: string) {
      if (!requestId || !decision.actor || !['manager', 'finance-director'].includes(decision.role) || !['approved', 'rejected'].includes(decision.outcome) || (decision.comment !== undefined && typeof decision.comment !== 'string')) throw new TypeError('Invalid decision or request ID');
      for (let attempt = 0; attempt < 30; attempt++) {
        try { return await client.invokeRPCWithOptions(flow.submitDecision, flowId(claimNumber), { ...decision, requestId }, { requestId }); }
        catch (error) {
          if (error instanceof RpcLockConflictError) { await sleep(100); continue; }
          if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
            const [state] = await client.getAttributes(flowId(claimNumber), claimState);
            if (state?.decision?.requestId === requestId) return { accepted: true };
            return { accepted: false, reason: state ? 'Decision not accepted: claim is already closed' : 'Claim not found or not ready' };
          }
          throw error;
        }
      }
      throw new Error('Decision could not be submitted due to contention; retry with the same request ID');
    },
    async read(claimNumber: string) { const [state] = await client.getAttributes(flowId(claimNumber), claimState); return state; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
