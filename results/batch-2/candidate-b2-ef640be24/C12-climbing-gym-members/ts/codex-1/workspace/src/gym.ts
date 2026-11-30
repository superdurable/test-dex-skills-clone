import { createHash } from 'node:crypto';
import { Attribute, AttributeMap, Channel, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions, StepList, Wait, declareRPCMethod, forceCompleteIfChannelsEmpty, goTo, jsonCodec, stringCodec, doubleCodec, booleanCodec } from '@superdurable/dex';

export type Member = { card: string; name: string; tier: string; waiverSigned: string; belayCertified: boolean };
export type MemberPatch = Partial<Omit<Member, 'card'>>;
export type CheckIn = { card: string; time: string };
type Command = { kind: 'checkin'; entry: CheckIn } | { kind: 'close' };
type LogState = { count: number };
export type Page = { token: number; entries: CheckIn[]; nextToken?: number };
const bucketCount = 1024;
const pageSize = 100;
export const members = new AttributeMap('members-v1', jsonCodec<Record<string, Member>>());
export const chunks = new AttributeMap('checkin-pages-v1', jsonCodec<CheckIn[]>());
export const logState = new Attribute('checkin-count-v1', jsonCodec<LogState>());
const commands = new Channel('checkin-commands-v1', jsonCodec<Command>());
export function canonicalCard(card: string): string {
  const value = card.trim().toUpperCase();
  if (!value) throw new Error('Card number is required');
  return value;
}
export function partition(card: string): string {
  return 'p' + (createHash('sha256').update(canonicalCard(card), 'utf8').digest().readUInt32BE(0) % bucketCount).toString().padStart(4, '0');
}
export function chunkKey(index: number): string { return `page-${index.toString().padStart(12, '0')}`; }

// dex:group group-id:log group-label:"Check-in log"
// dex:explanation text:"Append queued check-ins or close the gym after the queue is drained."
class ProcessCheckIns implements Step<boolean> {
  readonly inputCodec = jsonCodec<boolean>();
  getStepType(): string { return 'ProcessCheckIns'; }
  getStepOptions(): StepOptions { return { executeLoadAttributeMapInstances: [chunks.load('current')] }; }
  waitFor(): Wait { return Wait.until(commands.forOne()); }
  execute(context: Context, closing: boolean): StepDecision {
    const [command] = commands.results(context);
    if (command.kind === 'close') closing = true;
    else {
      const state = logState.get(context) ?? { count: 0 };
      const current = chunks.get(context, 'current') ?? [];
      const next = [...current, command.entry];
      if (next.length === pageSize) {
        chunks.set(context, chunkKey(Math.floor(state.count / pageSize)), next);
        chunks.set(context, 'current', []);
      } else chunks.set(context, 'current', next);
      logState.set(context, { count: state.count + 1 });
    }
    if (closing) return forceCompleteIfChannelsEmpty('closed', { step: ProcessCheckIns, input: true }, commands);
    return goTo(ProcessCheckIns, false);
  }
}
export class GymFlow implements Flow<boolean> {
  private readonly process = new ProcessCheckIns();
  getFlowType(): string { return 'GymFlow'; }
  getSteps(): StepList<boolean> { return StepList.startStep(this.process); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [members, chunks, logState], channels: [commands] }; }
  registerMember(ctx: Context, input: Member): RPCResult<boolean> {
    const card = canonicalCard(input.card); const key = partition(card);
    const bucket = members.get(ctx, key) ?? {};
    if (bucket[card]) return { output: false };
    if (!input.name || !input.tier || !/^\d{4}-\d{2}-\d{2}$/.test(input.waiverSigned) || typeof input.belayCertified !== 'boolean') throw new Error('Invalid member');
    members.set(ctx, key, { ...bucket, [card]: { ...input, card } });
    return { output: true };
  }
  updateMember(ctx: Context, input: { card: string; patch: MemberPatch }): RPCResult<Member | null> {
    const card = canonicalCard(input.card); const key = partition(card);
    const bucket = members.get(ctx, key) ?? {}; const existing = bucket[card];
    if (!existing) return { output: null };
    const { name = existing.name, tier = existing.tier, waiverSigned = existing.waiverSigned, belayCertified = existing.belayCertified } = input.patch;
    if (!name || !tier || !/^\d{4}-\d{2}-\d{2}$/.test(waiverSigned) || typeof belayCertified !== 'boolean') throw new Error('Invalid member');
    const updated = { card, name, tier, waiverSigned, belayCertified };
    members.set(ctx, key, { ...bucket, [card]: updated }); return { output: updated };
  }
  getMember(ctx: Context, cardInput: string): RPCResult<Member | null> {
    const card = canonicalCard(cardInput); return { output: members.get(ctx, partition(card))?.[card] ?? null };
  }
  addCheckIn(ctx: Context, input: CheckIn): void {
    const card = canonicalCard(input.card);
    if (!input.time || !Number.isFinite(Date.parse(input.time))) throw new Error('Invalid check-in time');
    commands.publish(ctx, { kind: 'checkin', entry: { card, time: input.time } });
  }
  closeGym(ctx: Context): void { commands.publish(ctx, { kind: 'close' }); }
  getLogCount(ctx: Context): RPCResult<number> { return { output: logState.get(ctx)?.count ?? 0 }; }
  getLogPage(ctx: Context, end: number): RPCResult<Page> {
    const count = logState.get(ctx)?.count ?? 0;
    if (!Number.isSafeInteger(end) || end < 0 || end > count) throw new Error('Invalid page token');
    const start = Math.max(0, end - pageSize); const result: CheckIn[] = [];
    const currentIndex = Math.floor(count / pageSize);
    for (let seq = end - 1; seq >= start; seq--) {
      const index = Math.floor(seq / pageSize);
      const page = chunks.get(ctx, index === currentIndex ? 'current' : chunkKey(index));
      const entry = page?.[seq % pageSize];
      if (!entry) throw new Error('Missing check-in page');
      result.push(entry);
    }
    return { output: { token: end, entries: result, ...(start > 0 ? { nextToken: start } : {}) } };
  }
}
declareRPCMethod(GymFlow, 'registerMember', { outputCodec: booleanCodec });
declareRPCMethod(GymFlow, 'updateMember', {});
declareRPCMethod(GymFlow, 'getMember', { inputCodec: stringCodec });
declareRPCMethod(GymFlow, 'addCheckIn', {});
declareRPCMethod(GymFlow, 'closeGym', {});
declareRPCMethod(GymFlow, 'getLogCount', { outputCodec: doubleCodec });
declareRPCMethod(GymFlow, 'getLogPage', { inputCodec: doubleCodec });
