import { Client, Registry, Worker, openBlobCache, IdReusePolicy } from '@superdurable/dex';
import { GymFlow, members, chunks, CURRENT, PAGE_SIZE, canonicalCard, chunkKey, type MemberInput, type MemberChange, type CheckIn } from './gym-flow.js';

export async function startController(serverAddress = '127.0.0.1:8801', directory = './.dex-cache') {
  const flow = new GymFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({directory, maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30_000}); }
  catch (e) { await worker.close(); cache.close(); throw e; }
  const client = new Client(registry, cache, {serverAddress});
  const flowId = (gym: string) => { if (!gym.trim()) throw new Error('gym ID required'); return `gym-${Buffer.from(gym, "utf8").toString("hex")}`; };
  return {
    async openGym(gym: string, requestId: string) { return client.startFlow(flow, flowId(gym), undefined, {requestId, ignoreAlreadyStarted:true, idReusePolicy:IdReusePolicy.DISALLOW}); },
    async registerMember(gym: string, input: MemberInput) {
      const key = canonicalCard(input.cardNumber);
      return client.invokeRPCWithOptions(flow.registerMember, flowId(gym), input, {lockAttributeMapInstances:[members.lock(key)], loadAttributeMapInstances:[members.load(key)]});
    },
    async updateMember(gym: string, input: MemberChange) {
      const key = canonicalCard(input.cardNumber);
      return client.invokeRPCWithOptions(flow.updateMember, flowId(gym), input, {lockAttributeMapInstances:[members.lock(key)], loadAttributeMapInstances:[members.load(key)]});
    },
    async getMember(gym: string, card: string) {
      const key = canonicalCard(card);
      return client.invokeRPCWithOptions(flow.getMember, flowId(gym), card, {loadAttributeMapInstances:[members.load(key)]});
    },
    async checkIn(gym: string, input: CheckIn) { await client.invokeRPC(flow.addCheckIn, flowId(gym), input); },
    async readLog(gym: string, pageToken?: number) {
      const high = pageToken ?? await client.invokeRPC(flow.getLogHead, flowId(gym));
      if (!Number.isSafeInteger(high) || high < 0) throw new Error('invalid page token');
      const low = Math.max(1, high-PAGE_SIZE+1);
      const keys = high ? [...new Set([CURRENT, chunkKey(high), chunkKey(low)])] : [CURRENT];
      const entries = await client.invokeRPCWithOptions(flow.getLogPage, flowId(gym), high, {loadAttributeMapInstances:keys.map(k=>chunks.load(k))});
      return {pageToken:high, entries, nextPageToken:low > 1 ? low - 1 : null};
    },
    async closeGym(gym: string) { await client.invokeRPC(flow.closeGym, flowId(gym)); },
    async waitClosed(gym: string) { return client.waitForFlow(flowId(gym), 30_000); },
    async stop() { await worker.close(); await client.close(); cache.close(); },
  };
}
