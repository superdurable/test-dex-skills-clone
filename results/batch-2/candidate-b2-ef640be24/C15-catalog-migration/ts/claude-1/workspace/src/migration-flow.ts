import {
  Attribute, Channel, Wait, deadEnd, doubleCodec, goToMany, StepMovement, gracefulComplete, goTo, jsonCodec,
  StepList,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { ExportRecord, NewCatalog, OldCatalog } from "./services.js";

export interface MigrationInput { readonly migrationNumber: number; readonly branchId: string }
export interface ReadCursor extends MigrationInput { readonly cursor: string }
export interface WriteLoop extends MigrationInput { readonly writerTurn: number }
export interface PageMessage {
  readonly firstSeq: number; // 0-based position of the first record in the export order
  readonly records: readonly ExportRecord[];
  readonly last: boolean;
}
export interface MigrationReport { readonly migrationNumber: number; readonly recordsRead: number; readonly recordsWritten: number }

const asObject = (v: unknown, name: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null) throw new TypeError(`invalid ${name}`);
  return v as Record<string, unknown>;
};
const inputCodec = jsonCodec<MigrationInput>({
  typeName: "MigrationInput",
  decode: (v) => { const o = asObject(v, "MigrationInput");
    if (typeof o.migrationNumber !== "number" || typeof o.branchId !== "string") throw new TypeError("invalid MigrationInput");
    return { migrationNumber: o.migrationNumber, branchId: o.branchId }; },
});
const readCursorCodec = jsonCodec<ReadCursor>({
  typeName: "ReadCursor",
  decode: (v) => { const o = asObject(v, "ReadCursor");
    if (typeof o.migrationNumber !== "number" || typeof o.branchId !== "string" || typeof o.cursor !== "string") throw new TypeError("invalid ReadCursor");
    return { migrationNumber: o.migrationNumber, branchId: o.branchId, cursor: o.cursor }; },
});
const writeLoopCodec = jsonCodec<WriteLoop>({
  typeName: "WriteLoop",
  decode: (v) => { const o = asObject(v, "WriteLoop");
    if (typeof o.migrationNumber !== "number" || typeof o.branchId !== "string" || typeof o.writerTurn !== "number") throw new TypeError("invalid WriteLoop");
    return { migrationNumber: o.migrationNumber, branchId: o.branchId, writerTurn: o.writerTurn }; },
});
const pageCodec = jsonCodec<PageMessage>({
  typeName: "PageMessage",
  decode: (v) => { const o = asObject(v, "PageMessage");
    if (typeof o.firstSeq !== "number" || !Array.isArray(o.records) || typeof o.last !== "boolean") throw new TypeError("invalid PageMessage");
    return o as unknown as PageMessage; },
});

export const recordsRead = new Attribute("records-read", doubleCodec);
export const recordsWritten = new Attribute("records-written", doubleCodec);
// Pages read but not yet written. Consumed strictly in publish (export) order.
const pages = new Channel("export-pages", pageCodec);

/** New-catalog reference: stable per migration and position in export order. */
export const recordReference = (migrationNumber: number, seq: number): string => `m${migrationNumber}-r${seq}`;

// dex:group group-id:read group-label:"Read old catalog"
// dex:explanation text:"Fetches the next export page and queues it for writing, without waiting for earlier pages to be written."
class ReadNextPage implements Step<ReadCursor> {
  public readonly inputCodec = readCursorCodec;
  constructor(private readonly oldCatalog: OldCatalog) {}
  public getStepType(): string { return "ReadNextPage"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 3 * 60_000,
      heartbeatTimeoutMs: 3 * 60_000, // one fetch is silent for up to a minute
      executeRetry: { maximumAttempts: 10, totalDurationMs: 60 * 60_000 },
      executeDurability: "sync",
    };
  }
  public async execute(context: AsyncContext, input: ReadCursor): Promise<StepDecision> {
    const page = await this.oldCatalog.fetchPage(input.branchId, input.cursor, context.cancellationSignal);
    const alreadyRead = recordsRead.get(context);
    const last = page.nextCursor === null;
    // Publish and count in one commit, so "read" always equals what is queued.
    pages.publish(context, { firstSeq: alreadyRead, records: page.records, last });
    recordsRead.set(context, alreadyRead + page.records.length);
    if (last) return deadEnd(); // reading branch ends; the writer branch completes the Flow
    return goTo(ReadNextPage, { ...input, cursor: page.nextCursor });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Writes each queued page to the new catalog one record at a time, in export order, then reports when the last page is written."
class WriteNextPage implements Step<WriteLoop> {
  public readonly inputCodec = writeLoopCodec;
  constructor(private readonly newCatalog: NewCatalog) {}
  public getStepType(): string { return "WriteNextPage"; }
  public waitFor(_context: Context, _input: WriteLoop): Wait { return Wait.until(pages.forOne()); }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30 * 60_000,
      heartbeatTimeoutMs: 2 * 60_000,
      executeRetry: { maximumAttempts: 10, totalDurationMs: 6 * 60 * 60_000 },
      executeDurability: "sync",
    };
  }
  public async execute(context: AsyncContext, input: WriteLoop): Promise<StepDecision> {
    const [page] = pages.results(context);
    if (page === undefined) throw new Error("no page consumed");
    // Resume inside the page after a retry; references make repeats harmless anyway.
    const checkpoint = context.hasLastHeartbeatValue() ? context.getLastHeartbeatValue<number>() : 0;
    for (let i = typeof checkpoint === "number" ? checkpoint : 0; i < page.records.length; i++) {
      if (context.cancellationSignal.aborted) throw new Error("canceled");
      await this.newCatalog.writeRecord(recordReference(input.migrationNumber, page.firstSeq + i), page.records[i]!, context.cancellationSignal);
      if (i % 50 === 49) await context.recordHeartbeat(i + 1);
    }
    const written = recordsWritten.get(context) + page.records.length;
    recordsWritten.set(context, written);
    if (!page.last) return goTo(WriteNextPage, { ...input, writerTurn: input.writerTurn + 1 });
    const read = recordsRead.get(context);
    if (read !== written) throw new Error(`migration ${input.migrationNumber}: read ${read} but wrote ${written}`);
    const report: MigrationReport = { migrationNumber: input.migrationNumber, recordsRead: read, recordsWritten: written };
    return gracefulComplete(report);
  }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts reading and writing as two parallel branches of the same migration."
class BeginMigration implements Step<MigrationInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "BeginMigration"; }
  public execute(_context: Context, input: MigrationInput): StepDecision {
    return goToMany(
      StepMovement.of(ReadNextPage, { ...input, cursor: "" }),
      StepMovement.of(WriteNextPage, { ...input, writerTurn: 0 }),
    );
  }
}

export class CatalogMigrationFlow implements Flow<MigrationInput> {
  private readonly begin = new BeginMigration();
  private readonly read: ReadNextPage;
  private readonly write: WriteNextPage;
  constructor(oldCatalog: OldCatalog, newCatalog: NewCatalog) {
    this.read = new ReadNextPage(oldCatalog);
    this.write = new WriteNextPage(newCatalog);
  }
  public getFlowType(): string { return "CatalogMigrationFlow"; }
  public getSteps(): StepList<MigrationInput> {
    return StepList.startStep(this.begin).otherSteps(this.read, this.write);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [recordsRead, recordsWritten], channels: [pages] };
  }
}
