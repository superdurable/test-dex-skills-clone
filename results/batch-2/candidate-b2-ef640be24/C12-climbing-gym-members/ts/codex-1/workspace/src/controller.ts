import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from '@superdurable/dex';
import { GymFlow, chunkKey, chunks, members, partition, type CheckIn, type Member, type MemberPatch } from './gym.js';

export async function startApplication(address = 'localhost:8080') {
  const flow = new GymFlow(); const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: '.dex-cache', maxBytes: 1 << 28 });
  const worker = new Worker(registry, cache, { serverAddress: address });
  try { await worker.start(); await worker.waitPullRegistered({ timeoutMs: 30_000 }); }
  catch (error) { await worker.close(); cache.close(); throw error; }
  const client = new Client(registry, cache, { serverAddress: address });
  const memberOptions = (card: string, write: boolean) => ({
    loadAttributeMapInstances: [members.load(partition(card))],
    ...(write ? { lockAttributeMapInstances: [members.lock(partition(card))] } : {}),
  });
  return {
    client, flow,
    openGym: (gymId: string) => client.startFlow(flow, gymId, false, { requestId: `open:${gymId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW }),
    registerMember: (gymId: string, member: Member) => client.invokeRPCWithOptions(flow.registerMember, gymId, member, memberOptions(member.card, true)),
    updateMember: (gymId: string, card: string, patch: MemberPatch) => client.invokeRPCWithOptions(flow.updateMember, gymId, { card, patch }, memberOptions(card, true)),
    getMember: (gymId: string, card: string) => client.invokeRPCWithOptions(flow.getMember, gymId, card, memberOptions(card, false)),
    addCheckIn: (gymId: string, entry: CheckIn) => client.invokeRPC(flow.addCheckIn, gymId, entry),
    closeGym: (gymId: string) => client.invokeRPC(flow.closeGym, gymId),
    getLogCount: (gymId: string) => client.invokeRPC(flow.getLogCount, gymId),
    getLogPage: async (gymId: string, token?: number) => {
      const end = token ?? await client.invokeRPC(flow.getLogCount, gymId);
      if (!Number.isSafeInteger(end) || end < 0) throw new Error('Invalid page token');
      const start = Math.max(0, end - 100);
      const keys = new Set(['current', chunkKey(Math.floor(start / 100)), chunkKey(Math.floor(Math.max(0, end - 1) / 100))]);
      return client.invokeRPCWithOptions(flow.getLogPage, gymId, end, { loadAttributeMapInstances: [...keys].map(key => chunks.load(key)) });
    },
    stop: async () => { await worker.close(); await client.close(); cache.close(); },
  };
}

// Fixed demo facts stand in for external sources; no external services are called.
async function demo() {
  const app = await startApplication(process.env.DEX_ADDRESS);
  const gym = `gym-demo-${process.pid}`;
  try {
    console.log('Opened:', gym, await app.openGym(gym));
    console.log('Registered:', await app.registerMember(gym, { card: ' abc-12345 ', name: 'Alex', tier: 'standard', waiverSigned: '2026-01-01', belayCertified: false }));
    console.log('Updated:', await app.updateMember(gym, 'ABC-12345', { belayCertified: true }));
    console.log('Member:', await app.getMember(gym, ' abc-12345'));
    await app.addCheckIn(gym, { card: 'abc-12345', time: '2026-11-24T12:00:00Z' });
    console.log('Log page (committed so far):', await app.getLogPage(gym));
    await app.closeGym(gym);
    console.log('Closed:', (await app.client.waitForFlow(gym, 30_000)).status);
    const [state] = await app.client.getAttributes(gym, chunks.instance('current'));
    console.log('Retained current log:', state);
  } finally { await app.stop(); }
}
if (process.argv[1]?.endsWith('/controller.js')) demo().catch(error => { console.error(error); process.exitCode = 1; });
