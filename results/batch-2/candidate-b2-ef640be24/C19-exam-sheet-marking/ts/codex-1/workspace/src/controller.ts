import { Client, Worker, Registry, openBlobCache, InitialAttribute, IdReusePolicy, FlowNotActiveOrNotFoundError, FlowClosingError, RpcLockConflictError } from '@superdurable/dex';
import { setTimeout as sleep } from 'node:timers/promises';
import { GradingFlow, grade, type Sheet } from './grading.js';
import { MarkingSessionFlow, counts, sessionId, gradingId, type Dependencies } from './session.js';

function validSheet(s: Sheet): boolean { return typeof s.gradingNumber === 'string' && s.gradingNumber.length > 0 && typeof s.sheet === 'string' && s.sheet.length > 0; }
export async function createController(address = '127.0.0.1:8801', cacheDirectory = './.dex-cache') {
  const grading = new GradingFlow();
  const dependencies: Dependencies = { grading };
  const session = new MarkingSessionFlow(dependencies);
  const registry = new Registry([session, grading]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 128 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  const client = new Client(registry, cache, { serverAddress: address });
  dependencies.client = client;
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); await client.close(); cache.close(); throw error; }
  return {
    async startSession(number: string, firstBatch: Sheet[], requestId: string) {
      if (!number || !requestId || firstBatch.length < 1 || firstBatch.length > 2000 || firstBatch.some(s => !validSheet(s)) || new Set(firstBatch.map(s => s.gradingNumber)).size !== firstBatch.length) throw new TypeError('Invalid session or first batch');
      return client.startFlow(session, sessionId(number), { sheets: firstBatch }, { idReusePolicy: IdReusePolicy.DISALLOW, requestId, ignoreAlreadyStarted: true, attributes: [InitialAttribute.of(counts, { waiting: firstBatch.length, grading: 0, graded: 0 })] });
    },
    async submitSheet(number: string, sheet: Sheet, requestId: string): Promise<'accepted' | 'full' | 'ended'> {
      if (!number || !requestId || !validSheet(sheet)) throw new TypeError('Invalid sheet or request ID');
      for (let attempt = 0; ; attempt++) {
        try { return await client.invokeRPCWithOptions(session.submitSheet, sessionId(number), sheet, { requestId }); }
        catch (error) {
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return 'ended';
          if (error instanceof RpcLockConflictError && attempt < 8) { await sleep(Math.min(10 * 2 ** attempt, 250)); continue; }
          throw error;
        }
      }
    },
    async sessionState(number: string) {
      const [state] = await client.getAttributes(sessionId(number), counts);
      const info = await client.describeFlow(sessionId(number));
      return { ...state, status: info.status };
    },
    async gradingState(number: string) {
      const [result] = await client.getAttributes(gradingId(number), grade);
      const info = await client.describeFlow(gradingId(number));
      return { result, status: info.status };
    },
    async regrade(sheet: Sheet, requestId: string) {
      if (!validSheet(sheet) || !requestId) throw new TypeError('Invalid sheet or request ID');
      return client.startFlow(grading, gradingId(sheet.gradingNumber), sheet, { idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING, requestId, ignoreAlreadyStarted: true });
    },
    async close() { await worker.close(); await client.close(); cache.close(); },
  };
}
