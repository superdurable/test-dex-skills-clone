import { Attribute, AttributeMap, Channel, StepList, Wait, goTo, forceCompleteIfChannelsEmpty, StepMovement, declareRPCMethod, jsonCodec, voidCodec, stringCodec, doubleCodec, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Member { cardNumber: string; name: string; tier: string; waiverSignedDate: string; belayCertified: boolean; version: number }
export type MemberInput = Omit<Member, 'version'>;
export interface MemberChange { cardNumber: string; expectedVersion: number; changes: Partial<Omit<MemberInput, 'cardNumber'>> }
export interface CheckIn { cardNumber: string; time: string }
export interface LogEntry extends CheckIn { sequence: number }
interface Chunk { entries: LogEntry[] }
export const members = new AttributeMap('members', jsonCodec<Member>());
export const chunks = new AttributeMap('checkin_chunks', jsonCodec<Chunk>());
export const logSequence = new Attribute('log_sequence', jsonCodec<number>());
const closing = new Attribute('closing', jsonCodec<boolean>());
const arrivals = new Channel('checkins', jsonCodec<CheckIn>());
const closure = new Channel('close_gym', voidCodec);
export const CURRENT = 'current';
export const PAGE_SIZE = 100;
export function canonicalCard(card: string): string {
  if (typeof card !== 'string') throw new Error('card number required');
  const value = card.trim().toUpperCase();
  if (!/^[A-Z0-9-]{1,100}$/.test(value)) throw new Error('card number must contain ASCII letters, digits or hyphens');
  return value;
}
export function chunkKey(sequence: number): string { return `chunk-${Math.floor((sequence - 1) / PAGE_SIZE)}`; }
function validateMember(m: MemberInput): void {
  if (typeof m.name !== 'string' || !m.name.trim() || typeof m.tier !== 'string' || !m.tier.trim() || typeof m.belayCertified !== 'boolean' || typeof m.waiverSignedDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(m.waiverSignedDate) || Number.isNaN(Date.parse(m.waiverSignedDate + 'T00:00:00Z')) || new Date(m.waiverSignedDate + 'T00:00:00Z').toISOString().slice(0,10) !== m.waiverSignedDate) throw new Error('invalid member fields');
}
// dex:group group-id:log group-label:"Gym log"
// dex:explanation text:"Record check-ins in bounded chunks until the gym closes."
class RecordCheckIns implements Step<void> {
  getStepType(): string { return 'RecordCheckIns'; }
  getStepOptions(): StepOptions { return { executeLoadAttributeMapInstances: [chunks.load(CURRENT)] }; }
  waitFor(_ctx: Context, _input: void): Wait { return Wait.anyOf(arrivals.atLeast(1), closure.forOne()); }
  execute(ctx: Context, _input: void): StepDecision {
    let seq = logSequence.get(ctx) ?? 0;
    let current = chunks.get(ctx, CURRENT)?.entries ?? [];
    for (const entry of arrivals.results(ctx)) {
      if (current.length === PAGE_SIZE) { chunks.set(ctx, chunkKey(current[0]!.sequence), {entries: current}); current = []; }
      current = [...current, {...entry, sequence: ++seq}];
    }
    chunks.set(ctx, CURRENT, {entries: current});
    logSequence.set(ctx, seq);
    const isClosing = (closing.get(ctx) ?? false) || closure.results(ctx).length > 0;
    if (isClosing) {
      closing.set(ctx, true);
      return forceCompleteIfChannelsEmpty(undefined, StepMovement.of(RecordCheckIns, undefined), arrivals);
    }
    return goTo(RecordCheckIns, undefined);
  }
}
export class GymFlow implements Flow<void> {
  private readonly recordCheckIns = new RecordCheckIns();
  getFlowType(): string { return 'GymFlow'; }
  getSteps() { return StepList.startStep(this.recordCheckIns); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[members, chunks, logSequence, closing], channels:[arrivals, closure]}; }
  registerMember(ctx: Context, input: MemberInput): RPCResult<Member | null> {
    const cardNumber = canonicalCard(input.cardNumber); validateMember(input);
    if (members.get(ctx, cardNumber)) return {output:null};
    const member = {...input, cardNumber, version:1}; members.set(ctx, cardNumber, member); return {output:member};
  }
  updateMember(ctx: Context, input: MemberChange): RPCResult<Member | null> {
    const cardNumber = canonicalCard(input.cardNumber); const old = members.get(ctx, cardNumber);
    if (!old || old.version !== input.expectedVersion) return {output:null};
    const {name = old.name, tier = old.tier, waiverSignedDate = old.waiverSignedDate, belayCertified = old.belayCertified} = input.changes;
    const updated = {cardNumber, name, tier, waiverSignedDate, belayCertified, version:old.version + 1}; validateMember(updated); members.set(ctx, cardNumber, updated); return {output:updated};
  }
  getMember(ctx: Context, input: string): RPCResult<Member | null> { return {output:members.get(ctx, canonicalCard(input)) ?? null}; }
  addCheckIn(ctx: Context, input: CheckIn): void {
    const cardNumber = canonicalCard(input.cardNumber);
    if (typeof input.time !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(input.time) || Number.isNaN(Date.parse(input.time))) throw new Error('time must be an ISO UTC timestamp');
    arrivals.publish(ctx, {cardNumber, time:input.time});
  }
  closeGym(ctx: Context): void { closure.publish(ctx, undefined); }
  getLogHead(ctx: Context): RPCResult<number> { return {output:logSequence.get(ctx) ?? 0}; }
  getLogPage(ctx: Context, high: number): RPCResult<LogEntry[]> {
    if (!Number.isSafeInteger(high) || high < 0) throw new Error('invalid page token');
    const low = Math.max(1, high - PAGE_SIZE + 1);
    const result: LogEntry[] = [];
    const keys = high ? [...new Set([chunkKey(high), chunkKey(low), CURRENT])] : [CURRENT];
    for (const key of keys) for (const entry of chunks.get(ctx, key)?.entries ?? []) if (entry.sequence >= low && entry.sequence <= high) result.push(entry);
    result.sort((a,b)=>b.sequence-a.sequence);
    if (result.length !== high - low + 1 && high !== 0) throw new Error('page not found');
    return {output:result};
  }
}
declareRPCMethod(GymFlow,'registerMember',{});
declareRPCMethod(GymFlow,'updateMember',{});
declareRPCMethod(GymFlow,'getMember',{inputCodec:stringCodec});
declareRPCMethod(GymFlow,'addCheckIn',{});
declareRPCMethod(GymFlow,'closeGym',{});
declareRPCMethod(GymFlow,'getLogHead',{outputCodec:doubleCodec});
declareRPCMethod(GymFlow,'getLogPage',{inputCodec:doubleCodec});
