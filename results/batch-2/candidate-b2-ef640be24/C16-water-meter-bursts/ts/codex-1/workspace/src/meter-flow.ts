import { Attribute, Channel, StepList, StepMovement, Wait, doubleCodec, forceCompleteIfChannelsEmpty, jsonCodec, optionalCodec, rpc, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

export interface Reading { meterId: string; sequence: string; volume: number }
export function validateReading(value: unknown): Reading {
  if (!value || typeof value !== 'object') throw new TypeError('Reading must be an object');
  const v = value as Partial<Reading>;
  if (typeof v.meterId !== 'string' || !v.meterId || typeof v.sequence !== 'string' || !v.sequence || typeof v.volume !== 'number' || !Number.isFinite(v.volume) || v.volume < 0) throw new TypeError('Invalid reading');
  return { meterId: v.meterId, sequence: v.sequence, volume: v.volume };
}
const readingCodec = jsonCodec<Reading>({ typeName: 'Reading', decode: validateReading });
const queue = new Channel('readings', readingCodec);
export const completed = new Attribute('completed', doubleCodec);

// These stand in for the two utility services. Real implementations must honor the
// cancellation signal and make the leak check safe to repeat after an uncertain outcome.
export interface Services {
  addConsumption(reading: Reading, signal: AbortSignal): Promise<void>;
  checkLeak(reading: Reading, signal: AbortSignal): Promise<{ leak: boolean }>;
}
export const fixedServices: Services = {
  async addConsumption() {},
  async checkLeak() { return { leak: false }; },
};

// dex:group group-id:readings group-label:"Process readings"
// dex:explanation text:"Add one reading and check it for leaks before taking the next."
class ProcessReading implements Step<Reading | undefined> {
  readonly inputCodec = optionalCodec(readingCodec);
  constructor(private readonly services: Services) {}
  getStepType(): string { return 'ProcessReading'; }
  getStepOptions() { return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 0 }, executeDurability: 'sync' as const }; }
  waitFor(_context: Context, input: Reading | undefined): Wait {
    return input === undefined ? Wait.until(queue.forOne()) : Wait.skipImmediately();
  }
  async execute(context: Context, input: Reading | undefined): Promise<StepDecision> {
    const reading = input ?? queue.results(context)[0];
    if (!reading) throw new Error('Missing reading');
    await this.services.addConsumption(reading, context.cancellationSignal);
    await this.services.checkLeak(reading, context.cancellationSignal);
    completed.set(context, (completed.get(context) ?? 0) + 1);
    return forceCompleteIfChannelsEmpty(null, StepMovement.of(ProcessReading, undefined), queue);
  }
}
export class MeterFlow implements Flow<Reading | undefined> {
  private readonly process: ProcessReading;
  constructor(services: Services) { this.process = new ProcessReading(services); }
  getFlowType(): string { return 'MeterFlow'; }
  getSteps() { return StepList.startStep(this.process); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [completed], channels: [queue] }; }
  @rpc({ inputCodec: readingCodec, isTransactional: true })
  publishReading(context: Context, reading: Reading): void { queue.publish(context, reading); }
}
