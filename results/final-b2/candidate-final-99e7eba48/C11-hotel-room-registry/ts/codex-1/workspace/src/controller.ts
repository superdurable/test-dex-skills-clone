import { createHash } from 'node:crypto';
import { AttributeMatch, Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, RpcLockConflictError } from '@superdurable/dex';
import { EditRoom, RoomDetails, RoomFlow, RoomState, registration, revision, roomState } from './room.js';

const statuses = new Set(['clean_and_vacant', 'occupied', 'needs_cleaning', 'out_of_order']);
function validate(details: RoomDetails): void {
  if (!details || typeof details.hotelCode !== 'string' || !details.hotelCode || typeof details.roomNumber !== 'string' || !details.roomNumber || !statuses.has(details.status) || typeof details.rateClass !== 'string' || !details.rateClass || typeof details.housekeepingNotes !== 'string' || !(details.lastCleanedAt === null || (typeof details.lastCleanedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(details.lastCleanedAt) && Number.isFinite(Date.parse(details.lastCleanedAt))))) throw new TypeError('Invalid room details; lastCleanedAt must be null or a UTC ISO timestamp');
}
function canonical(d: RoomDetails): RoomDetails { return { hotelCode: d.hotelCode, roomNumber: d.roomNumber, status: d.status, rateClass: d.rateClass, housekeepingNotes: d.housekeepingNotes, lastCleanedAt: d.lastCleanedAt }; }
export function roomId(hotelCode: string, roomNumber: string): string {
  if (!hotelCode || !roomNumber) throw new TypeError('hotelCode and roomNumber are required');
  return `room-${Buffer.from(hotelCode).toString('hex')}-${Buffer.from(roomNumber).toString('hex')}`;
}
export class RegistrationConflict extends Error { constructor() { super('Room already registered with different details'); } }
export class RetryEdit extends Error { constructor() { super('Room is being changed; refresh and try again'); } }
export class RoomController {
  constructor(private readonly client: Client, private readonly flow: RoomFlow, private readonly projectToPostgres = true) {}
  async register(details: RoomDetails): Promise<{ state: RoomState; revision: string }> {
    validate(details);
    const d = canonical(details), id = roomId(d.hotelCode, d.roomNumber);
    const requestId = createHash('sha256').update(JSON.stringify(d)).digest('hex');
    try {
      await this.client.startFlow(this.flow, id, undefined, { requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(registration, d), InitialAttribute.of(roomState, { ...d, keyCard: null }), InitialAttribute.of(revision, 0n)],
        ...(this.projectToPostgres ? { configOverride: { attributeStoreNames: ['rooms'] } } : {}) });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const [original] = await this.client.getAttributes(id, registration);
      if (!original || JSON.stringify(canonical(original)) !== JSON.stringify(d)) throw new RegistrationConflict();
    }
    return this.get(d.hotelCode, d.roomNumber);
  }
  async get(hotelCode: string, roomNumber: string): Promise<{ state: RoomState; revision: string }> {
    const [state, rev] = await this.client.getAttributes(roomId(hotelCode, roomNumber), roomState, revision);
    if (!state || rev === undefined) throw new Error('Room state missing');
    return { state, revision: rev.toString() };
  }
  async edit(hotelCode: string, roomNumber: string, edit: EditRoom) {
    validate({ hotelCode, roomNumber, ...edit });
    if (!/^(0|[1-9]\d*)$/.test(edit.expectedRevision)) throw new TypeError('Invalid expected revision');
    try {
      const result = await this.client.invokeRPC(this.flow.editRoom, roomId(hotelCode, roomNumber), edit);
      if (!result.applied) throw new RetryEdit();
      return result;
    } catch (error) { if (error instanceof RpcLockConflictError) throw new RetryEdit(); throw error; }
  }
  async resyncProjection(hotelCode: string, roomNumber: string) {
    return this.client.invokeRPC(this.flow.resyncRoom, roomId(hotelCode, roomNumber));
  }
  async waitForChange(hotelCode: string, roomNumber: string, afterRevision: string, timeoutMs = 30000) {
    if (!/^(0|[1-9]\d*)$/.test(afterRevision) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new TypeError('Invalid revision or timeout');
    await this.client.waitForAttributeMatch(roomId(hotelCode, roomNumber), revision, AttributeMatch.greaterThan(BigInt(afterRevision)), { requestTimeoutMs: timeoutMs });
    return this.get(hotelCode, roomNumber);
  }
}
