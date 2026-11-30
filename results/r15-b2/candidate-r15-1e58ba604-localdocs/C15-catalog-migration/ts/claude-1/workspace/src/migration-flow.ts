import {
  Attribute, Channel, IndexType, StepList, StepMovement, Timer, Wait,
  deadEnd, doubleCodec, goTo, goToMany, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { fetchExportPage, writeNewCatalogRecord, type CatalogRecord } from "./catalog-services.js";

export interface MigrationInput {
  readonly migrationNumber: string;
  readonly branchId: string;
}
export interface MigrationResult {
  readonly migrationNumber: string;
  readonly recordsRead: number;
  readonly recordsWritten: number;
}
// A slice of an export page, queued in export order. `readThrough` is the cumulative number of
// records read up to and including this chunk; `last` marks the end of the export.
interface Chunk {
  readonly records: readonly CatalogRecord[];
  readonly readThrough: number;
  readonly last: boolean;
}

const inputCodec = jsonCodec<MigrationInput>();
const chunkCodec = jsonCodec<Chunk>();

const CHUNK_SIZE = 100; // records per write Step execution: bounds progress lag and retry rework
const MAX_QUEUED_CHUNKS = 800; // Channel holds at most 1000 pending messages; reading pauses only near that

// Progress, readable by librarians. The reader owns the first group, the writer the second.
export const migrationStatus = new Attribute("migration-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" });
export const recordsRead = new Attribute("records-read", doubleCodec);
export const recordsWritten = new Attribute("records-written", doubleCodec);
const nextCursor = new Attribute("next-cursor", stringCodec);
const chunksQueued = new Attribute("chunks-queued", doubleCodec);
const chunksWritten = new Attribute("chunks-written", doubleCodec);
const chunks = new Channel("chunks", chunkCodec);

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts the reader and the writer so reading proceeds while earlier records are written."
class StartMigration implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "StartMigration"; }
  public execute(context: Context, input: MigrationInput): StepDecision {
    migrationStatus.set(context, "migrating");
    recordsRead.set(context, 0);
    recordsWritten.set(context, 0);
    chunksQueued.set(context, 0);
    chunksWritten.set(context, 0);
    nextCursor.set(context, "");
    return goToMany(StepMovement.of(ReadPage, input), StepMovement.of(WriteChunk, input));
  }
}

// dex:group group-id:read group-label:"Read old catalog"
// dex:explanation text:"Fetches the next export page and queues its records in order for the writer."
class ReadPage implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "ReadPage"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10 * 60_000, heartbeatTimeoutMs: 10 * 60_000 };
  }
  public async execute(context: AsyncContext, input: MigrationInput): Promise<StepDecision> {
    // Back pressure: only when the writer is so far behind that the Channel could overflow.
    if (chunksQueued.get(context) - chunksWritten.get(context) >= MAX_QUEUED_CHUNKS) {
      return goTo(AwaitWriter, input);
    }
    const page = await fetchExportPage(input.branchId, nextCursor.get(context), context.cancellationSignal);
    const records = page.records;
    const last = page.next_cursor === null;
    const readBefore = recordsRead.get(context);
    let queued = chunksQueued.get(context);
    const pieces: Chunk[] = [];
    for (let i = 0; i < records.length; i += CHUNK_SIZE) {
      const end = Math.min(i + CHUNK_SIZE, records.length);
      pieces.push({ records: records.slice(i, end), readThrough: readBefore + end, last: false });
    }
    if (last) {
      if (pieces.length === 0) pieces.push({ records: [], readThrough: readBefore, last: true });
      else pieces[pieces.length - 1] = { ...pieces[pieces.length - 1], last: true };
    }
    for (const piece of pieces) {
      chunks.publish(context, piece);
      queued += 1;
    }
    chunksQueued.set(context, queued);
    recordsRead.set(context, readBefore + records.length);
    if (last) {
      migrationStatus.set(context, "read-complete");
      return deadEnd();
    }
    nextCursor.set(context, page.next_cursor as string);
    return goTo(ReadPage, input);
  }
}

// dex:group group-id:read group-label:"Read old catalog"
// dex:explanation text:"Pauses reading briefly while the write queue is nearly full."
class AwaitWriter implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "AwaitWriter"; }
  public waitFor(_context: Context, _input: MigrationInput): Wait {
    return Wait.until(Timer.byDuration(2_000, "write-queue-drain"));
  }
  public execute(_context: Context, input: MigrationInput): StepDecision {
    return goTo(ReadPage, input);
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Writes the next queued chunk one record at a time in export order, then reports the totals after the last chunk."
class WriteChunk implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "WriteChunk"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30 * 60_000, heartbeatTimeoutMs: 30 * 60_000 };
  }
  public waitFor(_context: Context, _input: MigrationInput): Wait {
    return Wait.until(chunks.forOne());
  }
  public async execute(context: AsyncContext, input: MigrationInput): Promise<StepDecision> {
    const [chunk] = chunks.results(context);
    if (chunk === undefined) throw new Error("no chunk consumed");
    // Strictly sequential; a retry rewrites from the start and the new catalog ignores repeats.
    for (const record of chunk.records) {
      await writeNewCatalogRecord(input.branchId, record, context.cancellationSignal);
    }
    const written = recordsWritten.get(context) + chunk.records.length;
    recordsWritten.set(context, written);
    chunksWritten.set(context, chunksWritten.get(context) + 1);
    if (!chunk.last) return goTo(WriteChunk, input);
    // The last chunk was queued in the same commit that set the final read count.
    const result: MigrationResult = {
      migrationNumber: input.migrationNumber,
      recordsRead: recordsRead.get(context),
      recordsWritten: written,
    };
    migrationStatus.set(context, "completed");
    return gracefulComplete(result);
  }
}

export class CatalogMigrationFlow implements Flow<MigrationInput> {
  private readonly startMigration = new StartMigration();
  private readonly readPage = new ReadPage();
  private readonly awaitWriter = new AwaitWriter();
  private readonly writeChunk = new WriteChunk();

  public getFlowType(): string { return "CatalogMigrationFlow"; }
  public readonly inputCodec = inputCodec;
  public getSteps(): StepList<MigrationInput> {
    return StepList.startStep(this.startMigration).otherSteps(this.readPage, this.awaitWriter, this.writeChunk);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [migrationStatus, recordsRead, recordsWritten, nextCursor, chunksQueued, chunksWritten],
      channels: [chunks],
    };
  }
}
