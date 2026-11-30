import { Attribute, Context, Flow, Step, StepDecision, StepList, PersistenceSchema, RPCResult, StepOptions, declareRPCMethod, goTo, jsonCodec, int64Codec, deadEnd } from '@superdurable/dex';

export type Status = 'clean_and_vacant' | 'occupied' | 'needs_cleaning' | 'out_of_order';
export interface RoomDetails { hotelCode: string; roomNumber: string; status: Status; rateClass: string; housekeepingNotes: string; lastCleanedAt: string | null }
export interface RoomState extends RoomDetails { keyCard: { systemId: string; status: 'ready' } | null }
export interface EditRoom { expectedRevision: string; status: Status; rateClass: string; housekeepingNotes: string; lastCleanedAt: string | null }
export const roomState = new Attribute<RoomState>('roomState', jsonCodec<RoomState>()).syncToAttributeStore();
export const registration = new Attribute<RoomDetails>('registration', jsonCodec<RoomDetails>());
export const revision = new Attribute('revision', int64Codec).syncToAttributeStore();

// This stand-in has a fixed result. A real provider must honor this stable key
// or support lookup by it before retrying an uncertain request.
async function setupKeyCards(_idempotencyKey: string): Promise<{ systemId: string; status: 'ready' }> {
  return { systemId: 'fixed-key-card-system', status: 'ready' };
}

// dex:group group-id:setup group-label:"Room setup"
// dex:explanation text:"Set up the room in the key-card system."
class SetUpKeyCards implements Step<void> {
  getStepType() { return 'SetUpKeyCards'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 600000, heartbeatTimeoutMs: 600000, executeRetry: { maximumAttempts: 3, totalDurationMs: 1900000 } }; }
  async execute(context: Context): Promise<StepDecision> {
    const result = await setupKeyCards(`${context.flowId}:key-card`);
    return goTo(RecordKeyCards, result);
  }
}
// dex:group group-id:setup group-label:"Room setup"
// dex:explanation text:"Record the completed key-card setup on the room."
class RecordKeyCards implements Step<{ systemId: string; status: 'ready' }> {
  getStepType() { return 'RecordKeyCards'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [roomState.lock()] }; }
  execute(context: Context, keyCard: { systemId: string; status: 'ready' }): StepDecision {
    const current = roomState.get(context);
    if (!current) throw new Error('room state missing');
    roomState.set(context, { ...current, keyCard });
    revision.set(context, revision.get(context) + 1n);
    return deadEnd();
  }
}
export class RoomFlow implements Flow<void> {
  private readonly setup = new SetUpKeyCards();
  private readonly record = new RecordKeyCards();
  getFlowType() { return 'RoomFlow'; }
  getSteps(): StepList<void> { return StepList.startStep<void>(this.setup).otherSteps(this.record); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [roomState, registration, revision] }; }
  resyncRoom(context: Context): RPCResult<boolean> {
    const current = roomState.get(context);
    if (!current) throw new Error('room state missing');
    roomState.set(context, current);
    revision.set(context, revision.get(context));
    return { output: true };
  }
  editRoom(context: Context, input: EditRoom): RPCResult<{ applied: boolean; state: RoomState; revision: string }> {
    const current = roomState.get(context);
    if (!current) throw new Error('room state missing');
    const rev = revision.get(context);
    if (input.expectedRevision !== rev.toString()) return { output: { applied: false, state: current, revision: rev.toString() } };
    const next = { ...current, status: input.status, rateClass: input.rateClass, housekeepingNotes: input.housekeepingNotes, lastCleanedAt: input.lastCleanedAt };
    roomState.set(context, next);
    revision.set(context, rev + 1n);
    return { output: { applied: true, state: next, revision: (rev + 1n).toString() } };
  }
}
declareRPCMethod(RoomFlow, 'editRoom', { lockAttributes: [roomState.lock()] });

declareRPCMethod(RoomFlow, 'resyncRoom', { lockAttributes: [roomState.lock()] });
