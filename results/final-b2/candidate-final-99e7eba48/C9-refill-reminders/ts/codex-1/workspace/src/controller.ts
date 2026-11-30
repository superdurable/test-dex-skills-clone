import { Client, IdReusePolicy, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { PrescriptionReminderFlow, type Prescription } from './reminder.js';
import { setTimeout as delay } from 'node:timers/promises';

export async function createController(serverAddress = '127.0.0.1:8801') {
  const flow = new PrescriptionReminderFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: './.dex-cache', maxBytes: 100_000_000 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30000 }); } catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  async function end(id: string, reason: 'refilled' | 'stopped', eventId: string) {
    for (let attempt = 0; ; attempt++) {
      try { return await client.invokeRPCWithOptions(flow.endReminders, id, reason, { requestId: eventId }); }
      catch (error) { if (!(error instanceof RpcLockConflictError) || attempt >= 20) throw error; await delay(100 * (attempt + 1)); }
    }
  }
  return {
    start: async (input: Prescription, requestId: string) => client.startFlow(flow, input.prescriptionId, input, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }),
    refill: (id: string, eventId: string) => end(id, 'refilled', eventId),
    stop: (id: string, eventId: string) => end(id, 'stopped', eventId),
    read: (id: string) => client.invokeRPC(flow.getReminderState, id),
    close: async () => { await worker.close(); await client.close(); cache.close(); },
  };
}
