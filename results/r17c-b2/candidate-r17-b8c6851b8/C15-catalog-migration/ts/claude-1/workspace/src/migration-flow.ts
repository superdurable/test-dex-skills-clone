import {
  Attribute, Channel, Timer, StepMovement, goToMany, Wait, StepList, StepRef, gracefulComplete, goTo, deadEnd, jsonCodec,
  int64Codec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

export interface MigrationInput { readonly migrationNumber: string; readonly branchId: string }
export interface CatalogRecord { record_number: number; title: string; refers_to_record_number: number | null }
export interface PageMessage { readonly records: CatalogRecord[]; readonly last: boolean }
export interface MigrationResult { readonly recordsRead: number; readonly recordsWritten: number }
interface ReadInput extends MigrationInput { readonly cursor: string | null }

const inputCodec = jsonCodec<MigrationInput>({ typeName: "MigrationInput", decode: (v) => v as MigrationInput });
const readInputCodec = jsonCodec<ReadInput>({ typeName: "ReadInput", decode: (v) => v as ReadInput });
const pageCodec = jsonCodec<PageMessage>({ typeName: "PageMessage", decode: (v) => v as PageMessage });
const resultCodec = jsonCodec<MigrationResult>({ typeName: "MigrationResult", decode: (v) => v as MigrationResult });
export { resultCodec };

// Progress state. Reader owns the read* attributes, writer owns the written* ones: no shared writes.
export const recordsRead = new Attribute("records-read", int64Codec);
export const pagesRead = new Attribute("pages-read", int64Codec);
export const recordsWritten = new Attribute("records-written", int64Codec);
export const pagesWritten = new Attribute("pages-written", int64Codec);
export const readFinished = new Attribute("read-finished", stringCodec);
const pages = new Channel("pages", pageCodec);

/** Max pages read ahead of the writer (bounds Flow state; 100 pages is a few MB). */
const MAX_BUFFERED_PAGES = 100;
const DAY = 24 * 3600_000;

export interface Services {
  fetchPage(branchId: string, cursor: string | null, signal: AbortSignal): Promise<{ records: CatalogRecord[]; next_cursor: string | null }>;
  writeRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void>;
}

class StartMigration implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartMigration"; }
  public execute(_context: Context, input: MigrationInput): StepDecision {
    // Reader and writer run in parallel so reading finishes as early as possible.
    return goToMany(StepMovement.of(ReadPage, { ...input, cursor: null }), StepMovement.of(WritePage, input));
  }
}

class ReadPage implements Step<ReadInput> {
  public readonly inputCodec = readInputCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "ReadPage"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { totalDurationMs: 7 * DAY },
    };
  }
  public waitFor(context: Context, _input: ReadInput): Wait {
    // Back pressure: pause reading while the writer is too far behind.
    if (pagesRead.get(context) - pagesWritten.get(context) >= BigInt(MAX_BUFFERED_PAGES)) {
      return Wait.until(Timer.byDuration(2_000, "backpressure"));
    }
    return Wait.skipImmediately();
  }
  public async execute(context: AsyncContext, input: ReadInput): Promise<StepDecision> {
    if (context.hasTimerFired()) return goTo(ReadPage, input);
    const page = await this.services.fetchPage(input.branchId, input.cursor, context.cancellationSignal);
    const last = page.next_cursor === null;
    pages.publish(context, { records: page.records, last });
    recordsRead.set(context, recordsRead.get(context) + BigInt(page.records.length));
    pagesRead.set(context, pagesRead.get(context) + 1n);
    if (last) {
      readFinished.set(context, "true");
      return deadEnd();
    }
    return goTo(ReadPage, { ...input, cursor: page.next_cursor });
  }
}

class WritePage implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "WritePage"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { totalDurationMs: 7 * DAY },
    };
  }
  public waitFor(_context: Context, _input: MigrationInput): Wait {
    return Wait.until(pages.forOne());
  }
  public async execute(context: AsyncContext, input: MigrationInput): Promise<StepDecision> {
    const [page] = pages.results(context);
    let written = recordsWritten.get(context);
    // Strictly sequential, in export order. record_number makes a re-run after a retry harmless.
    for (const record of page.records) {
      await this.services.writeRecord(input.branchId, record, context.cancellationSignal);
      written += 1n;
      await context.recordHeartbeat(null);
    }
    recordsWritten.set(context, written);
    pagesWritten.set(context, pagesWritten.get(context) + 1n);
    if (page.last) {
      // The last page was published in the same commit that counted it, so the read count is final here.
      const result: MigrationResult = { recordsRead: Number(recordsRead.get(context)), recordsWritten: Number(written) };
      return gracefulComplete(result);
    }
    return goTo(WritePage, input);
  }
}

export class CatalogMigrationFlow implements Flow<MigrationInput> {
  private readonly start = new StartMigration();
  private readonly readPage: ReadPage;
  private readonly writePage: WritePage;
  public constructor(services: Services) {
    this.readPage = new ReadPage(services);
    this.writePage = new WritePage(services);
  }
  public getFlowType(): string { return "CatalogMigrationFlow"; }
  public getSteps(): StepList<MigrationInput> {
    return StepList.startStep(this.start).otherSteps(this.readPage, this.writePage);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [recordsRead, pagesRead, recordsWritten, pagesWritten, readFinished], channels: [pages] };
  }
}
void StepRef;
