import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ExpenseClaimFlow, claim, status, decision, paymentNumber, type Claim, type Decision } from './expense-claim.js';

export async function createController(address = '127.0.0.1:8801', cacheDirectory = '.dex-cache') {
  const flow = new ExpenseClaimFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  const client = new Client(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  const id = (number: string) => `expense-${createHash("sha256").update(number).digest("hex")}`;
  return {
    async start(input: Claim) {
      if (!input.claimNumber || !input.employee || !input.manager || !input.financeDirector || !input.description || !Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) throw new TypeError('Invalid claim; amountCents must be a positive integer.');
      try {
        await client.startFlow(flow, id(input.claimNumber), input, { requestId: createHash('sha256').update(JSON.stringify([input.claimNumber, input.employee, input.manager, input.financeDirector, input.amountCents, input.description])).digest('hex'), ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW, attributes: [InitialAttribute.of(claim, input), InitialAttribute.of(status, input.amountCents <= 50_000 ? 'approved' : 'awaiting_manager')] });
      } catch (e) { if (e instanceof FlowAlreadyStartedError) throw new Error('Claim number already exists', { cause: e }); throw e; }
      return id(input.claimNumber);
    },
    async decide(number: string, input: Decision) {
      if (!input.actor || !['manager', 'financeDirector'].includes(input.role) || !['approved', 'rejected'].includes(input.outcome) || (input.comment !== undefined && typeof input.comment !== 'string')) throw new TypeError('Invalid decision');
      for (let attempt = 0; attempt < 30; attempt++) {
        try { return await client.invokeRPC(flow.submitDecision, id(number), input); }
        catch (e) {
          if (e instanceof RpcLockConflictError) { await delay(100); continue; }
          if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) return { accepted: false, reason: 'Decision not accepted: claim is closed or missing.' };
          throw e;
        }
      }
      throw new Error('Decision could not be confirmed due to lock contention; retry the request.');
    },
    async read(number: string) {
      const [details, current, recordedDecision, payment] = await client.getAttributes(id(number), claim, status, decision, paymentNumber);
      return { claim: details, status: current, decision: recordedDecision, paymentNumber: payment };
    },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
