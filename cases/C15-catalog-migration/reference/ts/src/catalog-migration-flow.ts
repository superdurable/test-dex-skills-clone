/** CatalogMigrationFlow: read export pages while a single writer stores the records in order. */

import {
  Attribute,
  Channel,
  StepList,
  StepMovement,
  Wait,
  deadEnd,
  doubleCodec,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { CatalogRecord, FakeNewCatalog, FakeOldCatalogExport } from "./catalog-services.js";

export interface CatalogMigration {
  readonly migrationNumber: string;
  readonly branchId: string;
}

export interface ExportReadPosition {
  readonly branchId: string;
  /** An empty cursor is the export's first page. */
  readonly pageCursor: string;
  readonly recordsRead: number;
}

export interface CatalogWriterProgress {
  readonly recordsWritten: number;
}

export interface FinishReadingInput {
  readonly recordsRead: number;
}

/** One record to write, or the end marker published after the last record. */
export interface RecordToWrite {
  readonly endOfExport: boolean;
  readonly record?: CatalogRecord;
  /** Set on the end marker: how many records the reader published. */
  readonly recordsRead?: number;
}

export interface MigrationReport {
  readonly recordsRead: number;
  readonly recordsWritten: number;
}

export const recordsRead = new Attribute("records-read", doubleCodec);
export const recordsWritten = new Attribute("records-written", doubleCodec);
// The writer is this Channel's only consumer; publish order is the export order.
export const recordsToWrite = new Channel(
  "recordsToWrite",
  jsonCodec<RecordToWrite>({ typeName: "RecordToWrite" }),
);

const ONE_MINUTE_MS = 60_000;

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start the export reader and the catalog writer side by side."
class StartMigration implements Step<CatalogMigration> {
  public getStepType(): string {
    return "StartMigration";
  }

  public execute(context: Context, migration: CatalogMigration): StepDecision {
    recordsRead.set(context, 0);
    recordsWritten.set(context, 0);
    return goToMany(
      StepMovement.of(ReadExportPage, { branchId: migration.branchId, pageCursor: "", recordsRead: 0 }),
      StepMovement.of(WriteCatalogRecord, { recordsWritten: 0 }),
    );
  }
}

// A page takes up to a minute; the client stops waiting before the 2-minute method timeout.
const EXPORT_CALL_TIMEOUT_MS = 90_000;

// dex:group group-id:reading group-label:"Reading"
// dex:explanation text:"Fetch one export page and publish its records to the writer in export order."
class ReadExportPage implements Step<ExportReadPosition> {
  public constructor(private readonly oldCatalog: FakeOldCatalogExport) {}

  public getStepType(): string {
    return "ReadExportPage";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * ONE_MINUTE_MS,
      // The export call sends no heartbeat; the default heartbeat timeout is 1 minute.
      heartbeatTimeoutMs: 2 * ONE_MINUTE_MS,
      executeRetry: { initialIntervalMs: 5_000, maximumIntervalMs: 5 * ONE_MINUTE_MS },
    };
  }

  public execute(context: Context, position: ExportReadPosition): StepDecision {
    const page = this.oldCatalog.fetchExportPage(position.branchId, position.pageCursor, EXPORT_CALL_TIMEOUT_MS);
    for (const record of page.records) {
      recordsToWrite.publish(context, { endOfExport: false, record });
    }
    const readSoFar = position.recordsRead + page.records.length;
    recordsRead.set(context, readSoFar);
    if (page.nextPageCursor !== undefined) {
      return goTo(ReadExportPage, {
        branchId: position.branchId,
        pageCursor: page.nextPageCursor,
        recordsRead: readSoFar,
      });
    }
    return goTo(FinishReading, { recordsRead: readSoFar });
  }
}

// dex:group group-id:reading group-label:"Reading"
// dex:explanation text:"Publish the end marker after the last record, so the writer finishes after every write."
class FinishReading implements Step<FinishReadingInput> {
  public getStepType(): string {
    return "FinishReading";
  }

  public execute(context: Context, input: FinishReadingInput): StepDecision {
    recordsToWrite.publish(context, { endOfExport: true, recordsRead: input.recordsRead });
    return deadEnd();
  }
}

// dex:group group-id:writing group-label:"Writing"
// dex:explanation text:"Write the next record to the new catalog, or finish the migration at the end marker."
class WriteCatalogRecord implements Step<CatalogWriterProgress> {
  public constructor(private readonly newCatalog: FakeNewCatalog) {}

  public getStepType(): string {
    return "WriteCatalogRecord";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: ONE_MINUTE_MS,
      executeRetry: { initialIntervalMs: 1_000, maximumIntervalMs: ONE_MINUTE_MS },
    };
  }

  public waitFor(_context: Context, _progress: CatalogWriterProgress): Wait {
    return Wait.until(recordsToWrite.forOne());
  }

  public execute(context: Context, progress: CatalogWriterProgress): StepDecision {
    const message = recordsToWrite.results(context)[0];
    if (message === undefined) {
      throw new Error("no record was delivered to the writer");
    }
    if (message.endOfExport) {
      const report: MigrationReport = {
        recordsRead: message.recordsRead ?? 0,
        recordsWritten: progress.recordsWritten,
      };
      return gracefulComplete(report);
    }
    if (message.record === undefined) {
      throw new Error("a record message without a record");
    }
    // The record number is the catalog's reference, so a retried write is ignored.
    this.newCatalog.writeRecord(message.record.recordNumber, message.record);
    const writtenSoFar = progress.recordsWritten + 1;
    recordsWritten.set(context, writtenSoFar);
    return goTo(WriteCatalogRecord, { recordsWritten: writtenSoFar });
  }
}

export class CatalogMigrationFlow implements Flow<CatalogMigration> {
  private readonly startMigration = new StartMigration();
  private readonly readExportPage: ReadExportPage;
  private readonly finishReading = new FinishReading();
  private readonly writeCatalogRecord: WriteCatalogRecord;

  public constructor(oldCatalog: FakeOldCatalogExport, newCatalog: FakeNewCatalog) {
    this.readExportPage = new ReadExportPage(oldCatalog);
    this.writeCatalogRecord = new WriteCatalogRecord(newCatalog);
  }

  public getFlowType(): string {
    return "CatalogMigrationFlow";
  }

  public getSteps(): StepList<CatalogMigration> {
    return StepList.startStep(this.startMigration).otherSteps(
      this.readExportPage,
      this.finishReading,
      this.writeCatalogRecord,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [recordsRead, recordsWritten], channels: [recordsToWrite] };
  }
}
