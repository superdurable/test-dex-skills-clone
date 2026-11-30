import { Attribute, Channel, Context, declareRPCMethod, goTo, int64Codec, jsonCodec, StepList, Wait, voidCodec, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export type Status = 'clean and vacant' | 'occupied' | 'needs cleaning' | 'out of order';
export interface Registration { hotelCode: string; roomNumber: string; status: Status; rateClass: string; housekeepingNotes: string; lastCleaned: string | null }
export interface Room extends Registration { keyCard: string | null }
export interface Change { expectedRevision: string; status: Status; rateClass: string; housekeepingNotes: string; lastCleaned: string | null }
export const room = new Attribute('room', jsonCodec<Room>()).syncToAttributeStore();
export const registration = new Attribute('registration', jsonCodec<Registration>());
export const revision = new Attribute('revision', int64Codec).syncToAttributeStore();
const idle = new Channel('idle', voidCodec);

// Fixed replacement for the key-card provider. A real provider must honor this stable idempotency key.
async function setupKeyCards(_idempotencyKey: string, _signal: AbortSignal): Promise<string> { return 'key-card-ready'; }

// dex:group group-id:setup group-label:"Room setup"
// dex:explanation text:"Set up the key card using the room identity as an idempotency key."
class SetupKeyCards implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'SetupKeyCards'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 600000, heartbeatTimeoutMs: 600000 }; }
  async execute(ctx: Context): Promise<StepDecision> {
    const result = await setupKeyCards(`${ctx.flowId}:key-card`, ctx.cancellationSignal);
    return goTo(RecordKeyCards, { result });
  }
}
// dex:group group-id:setup group-label:"Room setup"
// dex:explanation text:"Record the key card result without overwriting concurrent room changes."
class RecordKeyCards implements Step<{result: string}> {
  getStepType() { return 'RecordKeyCards'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [room.lock()] }; }
  execute(ctx: Context, input: {result: string}): StepDecision {
    const current = room.get(ctx)!;
    room.set(ctx, { ...current, keyCard: input.result });
    revision.set(ctx, revision.get(ctx) + 1n);
    return goTo(KeepRoomOpen, undefined);
  }
}
// dex:group group-id:live group-label:"Live room"
// dex:explanation text:"Keep the room available for staff changes."
class KeepRoomOpen implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'KeepRoomOpen'; }
  waitFor(): Wait { return Wait.allOf(idle.forOne()); }
  execute(): StepDecision { return goTo(KeepRoomOpen, undefined); }
}
export class RoomFlow implements Flow<void> {
  private readonly setup = new SetupKeyCards();
  private readonly record = new RecordKeyCards();
  private readonly keep = new KeepRoomOpen();
  getFlowType() { return 'RoomFlow'; }
  getSteps(): StepList<void> { return StepList.startStep(this.setup).otherSteps(this.record, this.keep); }
  getPersistenceSchema(): PersistenceSchema { return {attributes: [room, registration, revision], channels: [idle]}; }
  changeRoom(ctx: Context, change: Change): RPCResult<{applied: boolean}> {
    if (revision.get(ctx).toString() !== change.expectedRevision) return {output: {applied: false}};
    const current = room.get(ctx)!;
    room.set(ctx, {...current, status: change.status, rateClass: change.rateClass, housekeepingNotes: change.housekeepingNotes, lastCleaned: change.lastCleaned});
    revision.set(ctx, revision.get(ctx) + 1n);
    return {output: {applied: true}};
  }
  resyncRoom(ctx: Context): void { room.set(ctx, room.get(ctx)!); revision.set(ctx, revision.get(ctx)); }
}
declareRPCMethod(RoomFlow, 'changeRoom', {lockAttributes: [room.lock()]});
declareRPCMethod(RoomFlow, 'resyncRoom', {lockAttributes: [room.lock()]});
