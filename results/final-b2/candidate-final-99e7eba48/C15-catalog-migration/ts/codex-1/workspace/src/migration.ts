import { Attribute, AttributeMap, Channel, StepList, StepMovement, Wait, doubleCodec, stringCodec, jsonCodec, goTo, goToMany, gracefulComplete, forceFail, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { fetchPage, writeRecord, type CatalogRecord } from './services.js';

export interface MigrationInput { migrationNumber: string; branch: string }
interface ReadInput extends MigrationInput { page: number }
interface PageMessage { records: CatalogRecord[]; end: boolean; branch: string }
interface WriteInput { index: number; branch: string }
const inputCodec = jsonCodec<MigrationInput>();
const readCodec = jsonCodec<ReadInput>();
const pageCodec = jsonCodec<PageMessage>();
const writeCodec = jsonCodec<WriteInput>();
export const readCount = new Attribute('records-read', doubleCodec);
export const writtenCount = new Attribute('records-written', doubleCodec);
export const branchName = new Attribute('branch', stringCodec);
export const migrationNumber = new Attribute('migration-number', stringCodec);
export const status = new Attribute('status', stringCodec);
const pages = new Channel('export-pages', pageCodec);
const activePage = new AttributeMap('active-page', pageCodec);
const CURRENT = 'current';

// dex:group group-id:prepare group-label:"Prepare migration"
// dex:explanation text:"Record the migration and start reading and writing concurrently."
class BeginMigration implements Step<MigrationInput> {
  readonly inputCodec = inputCodec;
  getStepType() { return 'BeginMigration'; }
  execute(ctx: Context, input: MigrationInput): StepDecision {
    if (!input.migrationNumber || !input.branch) return forceFail('Migration number and branch are required');
    migrationNumber.set(ctx, input.migrationNumber); branchName.set(ctx, input.branch);
    readCount.set(ctx, 0); writtenCount.set(ctx, 0); status.set(ctx, 'running');
    return goToMany(StepMovement.of(ReadExportPage, { ...input, page: 0 }), StepMovement.of(AwaitExportPage, undefined));
  }
}
// dex:group group-id:read group-label:"Read export"
// dex:explanation text:"Read one export page and queue it for the ordered writer."
class ReadExportPage implements Step<ReadInput> {
  readonly inputCodec = readCodec;
  getStepType() { return 'ReadExportPage'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 70_000, heartbeatTimeoutMs: 70_000, executeRetry: { maximumAttempts: 5, totalDurationMs: 400_000 } }; }
  async execute(ctx: AsyncContext, input: ReadInput): Promise<StepDecision> {
    const page = await fetchPage(input.branch, input.page, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(65_000)]));
    const count = readCount.get(ctx) + page.records.length;
    if (page.records.length > 500 || count > 2_000_000 || (page.nextPage !== null && page.nextPage <= input.page)) return forceFail('Invalid export page');
    readCount.set(ctx, count);
    pages.publish(ctx, { records: page.records, end: false, branch: input.branch });
    if (page.nextPage === null) { pages.publish(ctx, { records: [], end: true, branch: input.branch }); return gracefulComplete(); }
    return goTo(ReadExportPage, { ...input, page: page.nextPage });
  }
}
// dex:group group-id:write group-label:"Write catalog"
// dex:explanation text:"Take the next page in export order or finish after the end marker."
class AwaitExportPage implements Step<void> {
  getStepType() { return 'AwaitExportPage'; }
  waitFor(): Wait { return Wait.until(pages.forOne()); }
  execute(ctx: Context): StepDecision {
    const page = pages.results(ctx)[0];
    if (!page) throw new Error('Missing page');
    if (page.end) { status.set(ctx, 'completed'); return gracefulComplete({ read: readCount.get(ctx), written: writtenCount.get(ctx) }); }
    if (page.records.length === 0) return goTo(AwaitExportPage, undefined);
    activePage.set(ctx, CURRENT, page);
    return goTo(WriteCatalogRecord, { index: 0, branch: page.branch });
  }
}
// dex:group group-id:write group-label:"Write catalog"
// dex:explanation text:"Write one record and checkpoint the count before advancing."
class WriteCatalogRecord implements Step<WriteInput> {
  readonly inputCodec = writeCodec;
  getStepType() { return 'WriteCatalogRecord'; }
  getStepOptions(): StepOptions { return { executeLoadAttributeMapInstances: [activePage.load(CURRENT)], executeMethodTimeoutMs: 30_000, heartbeatTimeoutMs: 30_000, executeRetry: { maximumAttempts: 5, totalDurationMs: 180_000 } }; }
  async execute(ctx: AsyncContext, input: WriteInput): Promise<StepDecision> {
    const page = activePage.get(ctx, CURRENT);
    const record = page?.records[input.index];
    if (!page || !record) throw new Error('Missing queued record');
    await writeRecord(input.branch, record, record.number, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(25_000)]));
    writtenCount.set(ctx, writtenCount.get(ctx) + 1);
    if (input.index + 1 < page.records.length) return goTo(WriteCatalogRecord, { ...input, index: input.index + 1 });
    activePage.delete(ctx, CURRENT);
    return goTo(AwaitExportPage, undefined);
  }
}
export class CatalogMigration implements Flow<MigrationInput> {
  private readonly begin = new BeginMigration();
  private readonly read = new ReadExportPage();
  private readonly awaitPage = new AwaitExportPage();
  private readonly write = new WriteCatalogRecord();
  getFlowType() { return 'CatalogMigration'; }
  getSteps() { return StepList.startStep(this.begin).otherSteps(this.read, this.awaitPage, this.write); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [readCount, writtenCount, branchName, migrationNumber, status, activePage], channels: [pages] }; }
}
