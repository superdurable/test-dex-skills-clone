import { Attribute, Channel, StepList, StepMovement, Wait, doubleCodec, goTo, goToMany, gracefulComplete, jsonCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import type { CatalogRecord, CatalogServices } from './services.js';

export interface MigrationInput { migrationNumber: string; branch: string }
type ReaderInput = MigrationInput & { page: number; count: number };
type Batch = { kind: 'page'; records: CatalogRecord[]; branch: string } | { kind: 'end' };
type WriteInput = { records: CatalogRecord[]; branch: string; index: number };
const inputCodec = jsonCodec<MigrationInput>();
const readerCodec = jsonCodec<ReaderInput>();
const batchCodec = jsonCodec<Batch>();
const writeCodec = jsonCodec<WriteInput>();
export const readCount = new Attribute('records-read', doubleCodec);
export const writtenCount = new Attribute('records-written', doubleCodec);
const batches = new Channel('export-pages', batchCodec);

// dex:group group-id:setup group-label:"Start"
// dex:explanation text:"Start the page reader and ordered writer together."
class Start implements Step<MigrationInput> {
  readonly inputCodec = inputCodec;
  getStepType() { return 'Start'; }
  execute(ctx: Context, input: MigrationInput): StepDecision {
    readCount.set(ctx, 0); writtenCount.set(ctx, 0);
    return goToMany(StepMovement.of(ReadPage, { ...input, page: 0, count: 0 }), StepMovement.of(AwaitPage, undefined));
  }
}
// dex:group group-id:read group-label:"Read export"
// dex:explanation text:"Fetch and enqueue one page while the writer proceeds independently."
class ReadPage implements Step<ReaderInput> {
  readonly inputCodec = readerCodec;
  constructor(private readonly services: CatalogServices) {}
  getStepType() { return 'ReadPage'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 90_000, executeRetry: { maximumAttempts: 10 }, executeDurability: 'sync' }; }
  async execute(ctx: AsyncContext, input: ReaderInput): Promise<StepDecision> {
    const page = await this.services.fetchPage(input.branch, input.page, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(70_000)]));
    if (page.records.length > 500 || input.count + page.records.length > 2_000_000 || (page.nextPage !== null && (!Number.isSafeInteger(page.nextPage) || page.nextPage <= input.page))) throw new Error('Invalid export page');
    const count = input.count + page.records.length;
    if (page.records.length) batches.publish(ctx, { kind: 'page', records: page.records, branch: input.branch });
    readCount.set(ctx, count);
    if (page.nextPage !== null) return goTo(ReadPage, { ...input, page: page.nextPage, count });
    batches.publish(ctx, { kind: 'end' });
    return gracefulComplete();
  }
}
// dex:group group-id:write group-label:"Write catalog"
// dex:explanation text:"Take the next page only after the preceding page is written."
class AwaitPage implements Step<void> {
  getStepType() { return 'AwaitPage'; }
  waitFor(): Wait { return Wait.until(batches.forOne()); }
  execute(ctx: Context): StepDecision {
    const [batch] = batches.results(ctx);
    if (!batch) throw new Error('Missing page');
    if (batch.kind === 'end') return gracefulComplete({ read: readCount.get(ctx), written: writtenCount.get(ctx) });
    return goTo(WriteRecord, { records: batch.records, branch: batch.branch, index: 0 });
  }
}
// dex:group group-id:write group-label:"Write catalog"
// dex:explanation text:"Write exactly one record and checkpoint its successful count before the next."
class WriteRecord implements Step<WriteInput> {
  readonly inputCodec = writeCodec;
  constructor(private readonly services: CatalogServices) {}
  getStepType() { return 'WriteRecord'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 10 }, executeDurability: 'sync' }; }
  async execute(ctx: AsyncContext, input: WriteInput): Promise<StepDecision> {
    const record = input.records[input.index];
    if (!record) throw new Error('Missing record');
    await this.services.writeRecord(input.branch, record, record.number, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(20_000)]));
    writtenCount.set(ctx, writtenCount.get(ctx) + 1);
    if (input.index + 1 < input.records.length) return goTo(WriteRecord, { ...input, index: input.index + 1 });
    return goTo(AwaitPage, undefined);
  }
}
export class MigrationFlow implements Flow<MigrationInput> {
  private readonly start = new Start();
  private readonly reader: ReadPage;
  private readonly awaitPage = new AwaitPage();
  private readonly writer: WriteRecord;
  constructor(services: CatalogServices) { this.reader = new ReadPage(services); this.writer = new WriteRecord(services); }
  getFlowType() { return 'LibraryCatalogMigration'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(this.reader, this.awaitPage, this.writer); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [readCount, writtenCount], channels: [batches] }; }
}
