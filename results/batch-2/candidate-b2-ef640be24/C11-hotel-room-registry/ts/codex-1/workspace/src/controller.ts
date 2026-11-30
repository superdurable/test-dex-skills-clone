import { createHash } from 'node:crypto';
import { AttributeMatch, Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, Registry, RpcLockConflictError, Worker, openBlobCache } from '@superdurable/dex';
import { RoomFlow, room, registration, revision, type Registration, type Change } from './room.js';

const statuses = new Set(['clean and vacant','occupied','needs cleaning','out of order']);
function validate(r: Registration | Change): void {
  if (!statuses.has(r.status) || typeof r.rateClass !== 'string' || !r.rateClass || typeof r.housekeepingNotes !== 'string' || !(r.lastCleaned === null || (typeof r.lastCleaned === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(r.lastCleaned) && !Number.isNaN(Date.parse(r.lastCleaned))))) throw new TypeError('Invalid room details');
}
function identity(hotel: string, number: string): string {
  if (!hotel || !number || typeof hotel !== 'string' || typeof number !== 'string') throw new TypeError('Hotel code and room number are required');
  return `room-${Buffer.from(hotel).toString('base64url')}.${Buffer.from(number).toString('base64url')}`;
}
function canonical(r: Registration): Registration { return {hotelCode:r.hotelCode,roomNumber:r.roomNumber,status:r.status,rateClass:r.rateClass,housekeepingNotes:r.housekeepingNotes,lastCleaned:r.lastCleaned}; }
export async function createController(serverAddress = 'localhost:7233', cacheDirectory = './.dex-cache') {
  const flow = new RoomFlow(); const registry = new Registry([flow]);
  const cache = openBlobCache({directory:cacheDirectory,maxBytes: 1 << 28});
  const worker = new Worker(registry, cache, {serverAddress});
  const client = new Client(registry, cache, {serverAddress});
  try { await worker.start(); await worker.waitPullRegistered({timeoutMs:30000}); } catch (e) { await worker.close(); await client.close(); cache.close(); throw e; }
  const get = async (hotel: string, number: string) => {
    const [state, version] = await client.getAttributes(identity(hotel,number), room, revision);
    if (!state || version === undefined) throw new Error('Room state missing');
    return {room:state, revision:version.toString()};
  };
  return {
    async register(input: Registration) {
      validate(input); const original = canonical(input); const id = identity(input.hotelCode,input.roomNumber);
      const requestId = createHash('sha256').update(JSON.stringify(original)).digest('hex');
      try {
        await client.startFlow(flow,id,undefined,{requestId,ignoreAlreadyStarted:true,idReusePolicy:IdReusePolicy.DISALLOW,attributes:[InitialAttribute.of(registration,original),InitialAttribute.of(room,{...original,keyCard:null}),InitialAttribute.of(revision,0n)],configOverride:{attributeStoreNames:['rooms']}});
      } catch (e) {
        if (!(e instanceof FlowAlreadyStartedError)) throw e;
        const [existing] = await client.getAttributes(id,registration);
        if (JSON.stringify(existing) !== JSON.stringify(original)) throw new Error('Room already exists with different registration details');
      }
      return get(input.hotelCode,input.roomNumber);
    },
    get,
    async change(hotel: string, number: string, change: Change) {
      validate(change); if (!/^(0|[1-9]\d*)$/.test(change.expectedRevision)) throw new TypeError('Invalid revision');
      try { const result = await client.invokeRPC(flow.changeRoom,identity(hotel,number),change); return result.applied ? {applied:true as const} : {applied:false as const, reason:'Room changed; refresh and try again'}; }
      catch (e) { if (e instanceof RpcLockConflictError) return {applied:false as const,reason:'Room is being changed; refresh and try again'}; throw e; }
    },
    async waitForChange(hotel: string, number: string, afterRevision: string, timeoutMs = 30000) {
      if (!/^(0|[1-9]\d*)$/.test(afterRevision) || timeoutMs <= 0) throw new TypeError('Invalid revision or timeout');
      await client.waitForAttributeMatch(identity(hotel,number),revision,AttributeMatch.greaterThan(BigInt(afterRevision)),{requestTimeoutMs:timeoutMs});
      return get(hotel,number);
    },
    async resync(hotel: string, number: string) { await client.invokeRPC(flow.resyncRoom,identity(hotel,number)); },
    async close() { await worker.close(); await client.close(); cache.close(); }
  };
}
