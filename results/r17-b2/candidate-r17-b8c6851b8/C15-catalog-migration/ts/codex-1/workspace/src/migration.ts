import {
  Attribute,
  ChannelMap,
  StepList,
  StepMovement,
  Wait,
  booleanCodec,
  deadEnd,
  doubleCodec,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { CatalogError, type CatalogServices } from "./catalog.js";
import type { ExportSpool } from "./spool.js";

const MAX_RECORDS = 2_000_000;
const WRITES_PER_STEP = 20;
const PAGES_PER_QUEUE = 500;

export const migrationNumber = new Attribute("migration-number", stringCodec);
export const branchId = new Attribute("branch-id", stringCodec);
export const recordsRead = new Attribute("records-read", doubleCodec);
export const recordsWritten = new Attribute("records-written", doubleCodec);
export const exportFinished = new Attribute("export-finished", booleanCodec);

const pagesReady = new ChannelMap("pages-ready", doubleCodec);
const pageQueue = (pageNumber: number): string => String(Math.floor(pageNumber / PAGES_PER_QUEUE));

interface ReadPosition {
  pageNumber: number;
  cursor: string | null;
}

interface WritePosition {
  pageNumber: number;
  offset: number;
}

export interface MigrationResult {
  recordsRead: number;
  recordsWritten: number;
}

function migrationBranch(context: Context): string {
  const branch = branchId.get(context);
  if (!branch) throw new Error("Missing migration branch");
  return branch;
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start the export reader and ordered catalog writer concurrently."
class StartMigration implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "StartMigration";
  }

  execute(context: Context, _input: void): StepDecision {
    if (!migrationNumber.get(context) || !branchId.get(context)) {
      return forceFail("Migration number and branch are required");
    }
    return goToMany(
      StepMovement.of(ReadExportPage, { pageNumber: 0, cursor: null }),
      StepMovement.of(AwaitExportPage, 0),
    );
  }
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Save the next export page and publish its availability before following the cursor."
class ReadExportPage implements Step<ReadPosition> {
  readonly inputCodec = jsonCodec<ReadPosition>({ typeName: "ReadPosition" });

  constructor(private readonly catalog: CatalogServices, private readonly spool: ExportSpool) {}

  getStepType(): string {
    return "ReadExportPage";
  }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 100_000, heartbeatTimeoutMs: 90_000 };
  }

  async execute(context: Context, { pageNumber, cursor }: ReadPosition): Promise<StepDecision> {
    const branch = migrationBranch(context);
    try {
      const page = await this.spool.getOrSave(context.runId, pageNumber,
        () => this.catalog.readPage(branch, cursor, context.cancellationSignal));
      const total = recordsRead.get(context) + page.records.length;
      if (total > MAX_RECORDS) return forceFail("Export exceeded the 2 million record limit");
      if (page.next_cursor !== null && (page.next_cursor === cursor || page.records.length === 0)) {
        return forceFail("Export cursor did not advance through the branch records");
      }
      recordsRead.set(context, total);
      pagesReady.publish(context, pageQueue(pageNumber), pageNumber);
      if (page.next_cursor === null) {
        exportFinished.set(context, true);
        return deadEnd();
      }
      return goTo(ReadExportPage, { pageNumber: pageNumber + 1, cursor: page.next_cursor });
    } catch (error) {
      if (error instanceof CatalogError && error.permanent) return forceFail(error.message);
      throw error;
    }
  }
}

// dex:group group-id:import group-label:"Import"
// dex:explanation text:"Wait for the reader to commit the next page in export order."
class AwaitExportPage implements Step<number> {
  readonly inputCodec = doubleCodec;

  getStepType(): string {
    return "AwaitExportPage";
  }

  waitFor(_context: Context, pageNumber: number): Wait {
    return Wait.until(pagesReady.forOne(pageQueue(pageNumber)));
  }

  execute(context: Context, pageNumber: number): StepDecision {
    const [readyPage] = pagesReady.results(context, pageQueue(pageNumber));
    if (readyPage !== pageNumber) return forceFail(`Expected export page ${pageNumber}`);
    return goTo(WriteCatalogBatch, { pageNumber, offset: 0 });
  }
}

// dex:group group-id:import group-label:"Import"
// dex:explanation text:"Write records one at a time in page order and checkpoint the acknowledged batch."
class WriteCatalogBatch implements Step<WritePosition> {
  readonly inputCodec = jsonCodec<WritePosition>({ typeName: "WritePosition" });

  constructor(private readonly catalog: CatalogServices, private readonly spool: ExportSpool) {}

  getStepType(): string {
    return "WriteCatalogBatch";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000,
      heartbeatTimeoutMs: 110_000,
      executeRetry: { totalDurationMs: 7 * 24 * 60 * 60_000 },
    };
  }

  async execute(context: Context, { pageNumber, offset }: WritePosition): Promise<StepDecision> {
    const branch = migrationBranch(context);
    const page = await this.spool.read(context.runId, pageNumber);
    const end = Math.min(offset + WRITES_PER_STEP, page.records.length);
    try {
      for (const record of page.records.slice(offset, end)) {
        await this.catalog.writeRecord(branch, record, context.cancellationSignal);
      }
    } catch (error) {
      if (error instanceof CatalogError && error.permanent) return forceFail(error.message);
      throw error;
    }

    const written = recordsWritten.get(context) + end - offset;
    recordsWritten.set(context, written);
    if (end < page.records.length) return goTo(WriteCatalogBatch, { pageNumber, offset: end });
    if (page.next_cursor !== null) return goTo(AwaitExportPage, pageNumber + 1);

    const read = recordsRead.get(context);
    if (!exportFinished.get(context) || written !== read) {
      return forceFail("Cannot complete migration because read and write checkpoints differ");
    }
    return gracefulComplete({ recordsRead: read, recordsWritten: written } satisfies MigrationResult);
  }
}

export class CatalogMigration implements Flow<void> {
  private readonly startMigration = new StartMigration();
  private readonly readExportPage: ReadExportPage;
  private readonly awaitExportPage = new AwaitExportPage();
  private readonly writeCatalogBatch: WriteCatalogBatch;

  constructor(catalog: CatalogServices, spool: ExportSpool) {
    this.readExportPage = new ReadExportPage(catalog, spool);
    this.writeCatalogBatch = new WriteCatalogBatch(catalog, spool);
  }

  getFlowType(): string {
    return "CatalogMigration";
  }

  getSteps(): StepList<void> {
    return StepList.startStep(this.startMigration).otherSteps(
      this.readExportPage,
      this.awaitExportPage,
      this.writeCatalogBatch,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [migrationNumber, branchId, recordsRead, recordsWritten, exportFinished],
      channels: [pagesReady],
    };
  }
}
