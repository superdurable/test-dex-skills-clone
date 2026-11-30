import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy } from '@superdurable/dex';
import { startAgentSession } from '@superdurable/dex-agents';
import { travelFlow } from './travel.js';

// This is a trusted application boundary. The caller must authenticate the employee
// and authorize access to their own employeeId before calling these methods.
export async function startController(serverAddress = '127.0.0.1:8801', cacheDirectory = '.dex-cache') {
  const registry = new Registry([travelFlow]);
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress });
  const id = (employeeId: string) => {
    if (!employeeId.trim()) throw new Error('employeeId is required');
    return `travel-${createHash('sha256').update(employeeId).digest('hex')}`;
  };
  return {
    start: async (employeeId: string) => {
      const flowId = id(employeeId);
      await startAgentSession(client, travelFlow, flowId, { initialMessage: null, sessionSettings: { model: 'fast' } }, { requestId: `start:${flowId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW });
      return flowId;
    },
    send: (employeeId: string, text: string) => client.invokeRPC(travelFlow.sendUserMessage, id(employeeId), { text }),
    approve: (employeeId: string, interruptId: string, approved: boolean) => client.invokeRPC(travelFlow.resolveInterrupt, id(employeeId), { interruptId, approved, rejectionMessage: approved ? null : 'Employee declined.' }),
    stop: (employeeId: string, turnId: string) => client.invokeRPC(travelFlow.cancelTurn, id(employeeId), { turnId }),
    setModel: (employeeId: string, model: 'fast' | 'careful') => {
      if (model !== 'fast' && model !== 'careful') throw new Error('Unknown model');
      return client.invokeRPC(travelFlow.updateSessionSettings, id(employeeId), { sessionSettings: { model } });
    },
    snapshot: (employeeId: string) => client.invokeRPC(travelFlow.getAgentSnapshot, id(employeeId)),
    history: (employeeId: string, beforeSequence: number | null = null, limit = 50) => client.invokeRPC(travelFlow.listAgentMessages, id(employeeId), { beforeSequence, limit }),
    events: (employeeId: string, resumeToken?: string) => client.readStream(id(employeeId), travelFlow.agentEvents, resumeToken, 20_000),
    close: async () => { await worker.close(); await client.close(); cache.close(); },
  };
}
