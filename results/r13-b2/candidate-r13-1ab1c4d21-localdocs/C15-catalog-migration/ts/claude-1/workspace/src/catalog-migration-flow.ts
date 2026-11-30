import {
  Attribute, Channel, StepList, StepMovement, StepRef, Wait, deadEnd, gracefulComplete, goTo, goToMany,
  int64Codec, jsonCodec, type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { fetchExportPage, writeNewRecord, type OldRecord } from "./catalog-services.js";

// One Flow per migration; Flow ID = `migration-<number>`.
export interface MigrationInput { readonly migrationNumber: string; readonly branchId: string }
export interface MigrationResult { readonly recordsRead: number; readonly recordsWritten: number }
interface PageMessage { readonly records: readonly OldRecord[]; readonly last: boolean; readonly readTotal: number }
interface ReadInput { readonly branchId: string; readonly cursor: string | null; readonly readTotal: number }
interface AwaitInput { readonly branchId: string; readonly writtenTotal: number }
interface WriteInput {
  readonly branchId: string; readonly remaining: readonly OldRecord[]; readonly last: boolean;
  readonly readTotal: number; readonly writtenTotal: number;
}

// Maximum pages read ahead of the writer (back pressure): 100 pages = 50,000 records in flight.
const READ_AHEAD_PAGES = 100;
const WRITE_BATCH = 100;
const HOUR = 3_600_000;

function jc<T>(typeName: string) {
  return jsonCodec<T>({ typeName, decode: (v) => v as T });
}
const inputCodec = jc<MigrationInput>("MigrationInput");
const readCodec = jc<ReadInput>("ReadInput");
const awaitCodec = jc<AwaitInput>("AwaitInput");
const writeCodec = jc<WriteInput>("WriteInput");

export const recordsRead = new Attribute("records-read", int64Codec);
export const recordsWritten = new Attribute("records-written", int64Codec);
const pages = new Channel("pages", jc<PageMessage>("PageMessage"));
const credits = new Channel("read-credits", jc<number>("Credit"));

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Opens read-ahead credits and starts the reader and the writer in parallel."
class StartMigration implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartMigration"; }
  public execute(context: Context, input: MigrationInput): StepDecision {
    recordsRead.set(context, 0n);
    recordsWritten.set(context, 0n);
    for (let i = 0; i < READ_AHEAD_PAGES; i++) credits.publish(context, i);
    return goToMany(
      StepMovement.of(new StepRef("ReadPage"), { branchId: input.branchId, cursor: null, readTotal: 0 } as ReadInput),
      StepMovement.of(new StepRef("AwaitPage"), { branchId: input.branchId, writtenTotal: 0 } as AwaitInput),
    );
  }
}

// dex:group group-id:read group-label:"Read old catalog"
// dex:explanation text:"Reads one export page whenever a read-ahead credit is free and queues it for the writer."
class ReadPage implements Step<ReadInput> {
  public readonly inputCodec = readCodec;
  public getStepType(): string { return "ReadPage"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 10 * 60_000,
      executeRetry: { totalDurationMs: 24 * HOUR },
    };
  }
  public waitFor(_context: Context, _input: ReadInput): Wait {
    return Wait.until(credits.forOne());
  }
  public async execute(context: AsyncContext, input: ReadInput): Promise<StepDecision> {
    // Read-only fetch: safe to repeat; the page and the cursor commit together with this result.
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(5 * 60_000)]);
    const page = await fetchExportPage(input.branchId, input.cursor, signal);
    const readTotal = input.readTotal + page.records.length;
    const last = page.next_cursor === null;
    pages.publish(context, { records: page.records, last, readTotal });
    recordsRead.set(context, BigInt(readTotal));
    if (last) return deadEnd();
    return goTo(ReadPage, { branchId: input.branchId, cursor: page.next_cursor, readTotal });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Takes the next page in export order."
class AwaitPage implements Step<AwaitInput> {
  public readonly inputCodec = awaitCodec;
  public getStepType(): string { return "AwaitPage"; }
  public waitFor(_context: Context, _input: AwaitInput): Wait {
    return Wait.until(pages.forOne());
  }
  public execute(context: Context, input: AwaitInput): StepDecision {
    const [page] = pages.results(context);
    return goTo(WriteBatch, {
      branchId: input.branchId, remaining: page.records, last: page.last,
      readTotal: page.readTotal, writtenTotal: input.writtenTotal,
    });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Writes up to 100 records one by one in export order, then records progress."
class WriteBatch implements Step<WriteInput> {
  public readonly inputCodec = writeCodec;
  public getStepType(): string { return "WriteBatch"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { totalDurationMs: 24 * HOUR },
    };
  }
  public async execute(context: AsyncContext, input: WriteInput): Promise<StepDecision> {
    const batch = input.remaining.slice(0, WRITE_BATCH);
    for (const record of batch) {
      // Keyed by record_number: a repeat after a retry is ignored by the new catalog.
      await writeNewRecord(input.branchId, record, context.cancellationSignal);
      await context.recordHeartbeat(null);
    }
    const writtenTotal = input.writtenTotal + batch.length;
    recordsWritten.set(context, BigInt(writtenTotal));
    const remaining = input.remaining.slice(WRITE_BATCH);
    if (remaining.length > 0) return goTo(WriteBatch, { ...input, remaining, writtenTotal });
    if (input.last) {
      return gracefulComplete({ recordsRead: input.readTotal, recordsWritten: writtenTotal } as MigrationResult);
    }
    credits.publish(context, 0); // page fully written: let the reader read one more page ahead
    return goTo(AwaitPage, { branchId: input.branchId, writtenTotal });
  }
}

export class CatalogMigrationFlow implements Flow<MigrationInput> {
  private readonly startMigration = new StartMigration();
  private readonly readPage = new ReadPage();
  private readonly awaitPage = new AwaitPage();
  private readonly writeBatch = new WriteBatch();
  public getFlowType(): string { return "CatalogMigrationFlow"; }
  public getSteps(): StepList<MigrationInput> {
    return StepList.startStep(this.startMigration).otherSteps(this.readPage, this.awaitPage, this.writeBatch);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [recordsRead, recordsWritten], channels: [pages, credits] };
  }
}
