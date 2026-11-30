import { createHash } from 'node:crypto';
import { Client, Registry, Worker, openBlobCache, IdReusePolicy } from '@superdurable/dex';
import { startAgentSession } from '@superdurable/dex-agents';
import { travelFlow } from './travel.js';

export type Model = 'fast' | 'careful';
// The caller must authenticate the employee and derive employeeId from that identity.
export function conversationId(employeeId: string): string {
  if (!employeeId.trim()) throw new Error('employeeId required');
  return `travel-${createHash('sha256').update(employeeId).digest('hex')}`;
}
export async function openController(serverAddress = '127.0.0.1:8801', cacheDirectory = './.dex-cache') {
  const registry = new Registry([travelFlow]);
  const cache = openBlobCache({directory:cacheDirectory, maxBytes:1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, {serverAddress});
  const id = conversationId;
  return {
    start: (employeeId:string) => startAgentSession(client, travelFlow, id(employeeId), {sessionSettings:{model:'fast'}}, {requestId:`start-${id(employeeId)}`, idReusePolicy:IdReusePolicy.DISALLOW, ignoreAlreadyStarted:true}),
    send: (employeeId:string, text:string) => client.invokeRPC(travelFlow.sendUserMessage, id(employeeId), {text}),
    stop: (employeeId:string, turnId:string) => client.invokeRPC(travelFlow.cancelTurn, id(employeeId), {turnId}),
    approve: (employeeId:string, interruptId:string, approved:boolean) => client.invokeRPC(travelFlow.resolveInterrupt, id(employeeId), {interruptId, approved, rejectionMessage:null}),
    setModel: (employeeId:string, model:Model) => { if (model !== 'fast' && model !== 'careful') throw new Error('Invalid model'); return client.invokeRPC(travelFlow.updateSessionSettings, id(employeeId), {sessionSettings:{model}}); },
    snapshot: (employeeId:string) => client.invokeRPC(travelFlow.getAgentSnapshot, id(employeeId)),
    history: (employeeId:string, beforeSequence:number|null = null) => client.invokeRPC(travelFlow.listAgentMessages, id(employeeId), {beforeSequence, limit:100}),
    events: (employeeId:string, resumeToken?:string) => client.readStream(id(employeeId), travelFlow.agentEvents, resumeToken, 30_000),
    close: async () => {await worker.close(); await client.close(); cache.close();},
  };
}
