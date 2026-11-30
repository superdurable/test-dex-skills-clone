import { Attribute, Channel, StepList, StepMovement, Wait, forceCompleteIfChannelsEmpty, optionalCodec, jsonCodec, doubleCodec, declareRPCMethod, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

export interface Reading { meterId: string; sequence: string; volume: number }
export function validateReading(value: unknown): Reading {
  if (!value || typeof value !== 'object') throw new TypeError('reading must be an object');
  const r = value as Partial<Reading>;
  if (typeof r.meterId !== 'string' || !r.meterId || typeof r.sequence !== 'string' || !r.sequence || typeof r.volume !== 'number' || !Number.isFinite(r.volume) || r.volume < 0) throw new TypeError('meterId and sequence must be nonempty strings and volume must be a nonnegative finite number');
  return {meterId: r.meterId, sequence: r.sequence, volume: r.volume};
}
const readingCodec = jsonCodec<Reading>({typeName:'Reading', decode: validateReading});
const inputCodec = optionalCodec(readingCodec);
const queue = new Channel('readings', readingCodec);
export const completed = new Attribute('completed', doubleCodec);

// These replace the two utility services. Real implementations must be idempotent.
export async function addConsumption(_reading: Reading): Promise<{accepted: true}> { return {accepted: true}; }
export async function checkLeak(_reading: Reading): Promise<{leak: false}> { return {leak: false}; }

// dex:group group-id:readings group-label:"Meter readings"
// dex:explanation text:"Apply each reading and check it for leaks before taking the next reading."
class HandleReading implements Step<Reading | undefined> {
  readonly inputCodec = inputCodec;
  getStepType(): string { return 'HandleReading'; }
  waitFor(_context: Context, input: Reading | undefined): Wait {
    return input === undefined ? Wait.until(queue.forOne()) : Wait.skipImmediately();
  }
  async execute(context: Context, input: Reading | undefined): Promise<StepDecision> {
    const reading = input ?? queue.results(context)[0];
    if (!reading) throw new Error('missing reading');
    await addConsumption(reading);
    await checkLeak(reading);
    completed.set(context, completed.get(context) + 1);
    return forceCompleteIfChannelsEmpty(null, StepMovement.of(HandleReading, undefined), queue);
  }
}
export class MeterReadingsFlow implements Flow<Reading | undefined> {
  private readonly handle = new HandleReading();
  getFlowType(): string { return 'MeterReadingsFlow'; }
  getSteps() { return StepList.startStep(this.handle); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[completed], channels:[queue]}; }
  submitReading(context: Context, reading: Reading): void { queue.publish(context, reading); }
}
declareRPCMethod(MeterReadingsFlow, 'submitReading', {inputCodec:readingCodec});
