import { createHash } from 'node:crypto';
import { Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { PrescriptionReminderFlow, state, type Prescription } from './reminders.js';

export async function createController(serverAddress = '127.0.0.1:8801') {
  const flow = new PrescriptionReminderFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (e) { await worker.close(); cache.close(); throw e; }
  const client = new Client(registry, cache, { serverAddress });
  const id = (prescriptionId: string) => `prescription-${createHash('sha256').update(prescriptionId).digest('hex')}`;
  async function end(prescriptionId: string, reason: 'refilled' | 'stop') {
    // A lock conflict is not an accepted action. Retry it without changing the reason.
    for (let attempt = 0; ; attempt++) {
      try { await client.invokeRPC(flow.endReminders, id(prescriptionId), reason); return; }
      catch (e) {
        if (e instanceof RpcLockConflictError && attempt < 100) { await new Promise(r => setTimeout(r, 100)); continue; }
        if (e instanceof FlowClosingError || e instanceof FlowNotActiveOrNotFoundError) {
          const [existing] = await client.getAttributes(id(prescriptionId), state);
          if (existing?.endReason) return;
        }
        throw e;
      }
    }
  }
  return {
    async start(p: Prescription) {
      if (!p.prescriptionId || !p.phone || typeof p.firstReminder !== 'string') throw new TypeError('Invalid prescription');
      const flowId = id(p.prescriptionId);
      try { await client.startFlow(flow, flowId, p, { requestId: `start:${p.prescriptionId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }); }
      catch (e) { if (e instanceof FlowAlreadyStartedError) throw new Error('Prescription already exists', { cause: e }); throw e; }
      return flowId;
    },
    refill: (prescriptionId: string) => end(prescriptionId, 'refilled'),
    stop: (prescriptionId: string) => end(prescriptionId, 'stop'),
    async read(prescriptionId: string) { const [value] = await client.getAttributes(id(prescriptionId), state); return value; },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
