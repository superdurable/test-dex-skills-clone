import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Wait,
  booleanCodec, deadEnd, doubleCodec, forceFail, goTo, goToMany, gracefulComplete, jsonCodec,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { PAGE_SIZE, type CatalogRecord, type NewCatalog, type OldCatalogExport } from "./services.js";

export interface MigrationRequest {
  readonly migrationNumber: number;
  readonly branchId: string;
}
export interface MigrationReport {
  readonly migrationNumber: number;
  readonly recordsRead: number;
  readonly recordsWritten: number;
}
interface ReadPosition extends MigrationRequest {
  readonly pageNumber: number;
  readonly cursor?: string;
}
interface WritePosition extends MigrationRequest {
  readonly pageNumber: number;
}
/** One export page, handed from the reader to the writer in export order. */
interface PageMessage {
  readonly pageNumber: number;
  readonly records: CatalogRecord[];
  readonly lastPage: boolean;
}

const requestCodec = jsonCodec<MigrationRequest>({ typeName: "MigrationRequest" });
const readPositionCodec = jsonCodec<ReadPosition>({ typeName: "ReadPosition" });
const writePositionCodec = jsonCodec<WritePosition>({ typeName: "WritePosition" });
const pageCodec = jsonCodec<PageMessage>({ typeName: "PageMessage" });

// Progress shown to librarians. Each has exactly one writing Step, so no locks are needed.
export const recordsRead = new Attribute("records-read", doubleCodec); // written by ReadExportPage
export const recordsWritten = new Attribute("records-written", doubleCodec); // written by WriteRecordsToNewCatalog
export const readingFinished = new Attribute("reading-finished", booleanCodec); // written by ReadExportPage
/** FIFO of pages: order is the export order. */
const exportedPages = new Channel("exported-pages", pageCodec);

const FETCH_TIMEOUT_MS = 90_000; // the export can take up to a minute
const WRITE_CALL_TIMEOUT_MS = 15_000;
const HEARTBEAT_EVERY_RECORDS = 10;

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Sets the progress counters to zero and starts reading and writing side by side."
class BeginMigration implements Step<MigrationRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string { return "BeginMigration"; }
  public execute(context: Context, request: MigrationRequest): StepDecision {
    recordsRead.set(context, 0);
    recordsWritten.set(context, 0);
    readingFinished.set(context, false);
    return goToMany(
      StepMovement.of(ReadExportPage, { ...request, pageNumber: 1 } satisfies ReadPosition),
      StepMovement.of(WriteRecordsToNewCatalog, { ...request, pageNumber: 1 } satisfies WritePosition),
    );
  }
}

// dex:group group-id:read group-label:"Read old catalog"
// dex:explanation text:"Fetches the next export page, queues it for the writer, and loops until the last page."
class ReadExportPage implements Step<ReadPosition> {
  public readonly inputCodec = readPositionCodec;
  public constructor(private readonly oldCatalog: OldCatalogExport) {}
  public getStepType(): string { return "ReadExportPage"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: FETCH_TIMEOUT_MS + 15_000,
      // 10 near-full attempts plus backoff; the old system is switched off on a fixed date.
      executeRetry: { maximumAttempts: 10, totalDurationMs: 10 * (FETCH_TIMEOUT_MS + 15_000) + 5 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(FailMigration),
    };
  }
  public async execute(context: AsyncContext, position: ReadPosition): Promise<StepDecision> {
    const page = await this.oldCatalog.fetchPage(
      position.branchId, position.cursor, AbortSignal.timeout(FETCH_TIMEOUT_MS));
    if (page.records.length > PAGE_SIZE) return forceFail(`export page ${position.pageNumber} exceeds ${PAGE_SIZE} records`);
    const lastPage = page.nextCursor === undefined;
    // Publish and counters commit together with this Step, so a retry never double-counts.
    exportedPages.publish(context, { pageNumber: position.pageNumber, records: page.records, lastPage });
    recordsRead.set(context, (recordsRead.get(context) ?? 0) + page.records.length);
    if (lastPage) {
      readingFinished.set(context, true);
      return deadEnd();
    }
    return goTo(ReadExportPage, { ...position, pageNumber: position.pageNumber + 1, cursor: page.nextCursor });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Writes each queued page to the new catalog one record at a time, in export order, then completes after the last page."
class WriteRecordsToNewCatalog implements Step<WritePosition> {
  public readonly inputCodec = writePositionCodec;
  public constructor(private readonly newCatalog: NewCatalog) {}
  public getStepType(): string { return "WriteRecordsToNewCatalog"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: PAGE_SIZE * WRITE_CALL_TIMEOUT_MS,
      heartbeatTimeoutMs: 2 * 60_000,
      executeRetry: { maximumAttempts: 10, totalDurationMs: 10 * PAGE_SIZE * WRITE_CALL_TIMEOUT_MS },
      executeFailure: ExecuteFailure.proceedTo(FailMigration),
    };
  }
  public waitFor(_context: Context, _position: WritePosition): Wait {
    return Wait.until(exportedPages.forOne());
  }
  public async execute(context: AsyncContext, position: WritePosition): Promise<StepDecision> {
    const [page] = exportedPages.results(context);
    if (page === undefined || page.pageNumber !== position.pageNumber) {
      return forceFail(`expected export page ${position.pageNumber}, got ${page?.pageNumber}`);
    }
    // After a retry, resume after the last heartbeat. Repeating a record is harmless anyway:
    // the new catalog ignores a repeated write of the same record number.
    let next = context.getLastHeartbeatValue<number>() ?? 0;
    for (; next < page.records.length; next++) {
      await this.newCatalog.writeRecord(position.branchId, page.records[next], AbortSignal.timeout(WRITE_CALL_TIMEOUT_MS));
      if ((next + 1) % HEARTBEAT_EVERY_RECORDS === 0) await context.recordHeartbeat(next + 1);
    }
    const written = (recordsWritten.get(context) ?? 0) + page.records.length;
    recordsWritten.set(context, written);
    if (!page.lastPage) {
      return goTo(WriteRecordsToNewCatalog, { ...position, pageNumber: position.pageNumber + 1 });
    }
    // The reader committed the last page together with the final read count, so it is complete here.
    const report: MigrationReport = {
      migrationNumber: position.migrationNumber,
      recordsRead: recordsRead.get(context) ?? 0,
      recordsWritten: written,
    };
    return gracefulComplete(report);
  }
}

// dex:group group-id:failure group-label:"Failure"
// dex:explanation text:"Ends the migration as failed after retries on reading or writing are used up."
class FailMigration implements Step<unknown> {
  public getStepType(): string { return "FailMigration"; }
  public execute(context: Context): StepDecision {
    return forceFail(`migration stopped: ${context.recoveryError?.detail ?? "unknown"}`);
  }
}

export class CatalogMigrationFlow implements Flow<MigrationRequest> {
  private readonly beginMigration = new BeginMigration();
  private readonly readExportPage: ReadExportPage;
  private readonly writeRecords: WriteRecordsToNewCatalog;
  private readonly failMigration = new FailMigration();

  public constructor(oldCatalog: OldCatalogExport, newCatalog: NewCatalog) {
    this.readExportPage = new ReadExportPage(oldCatalog);
    this.writeRecords = new WriteRecordsToNewCatalog(newCatalog);
  }
  public getFlowType(): string { return "CatalogMigrationFlow"; }
  public getSteps(): StepList<MigrationRequest> {
    return StepList.startStep(this.beginMigration).otherSteps(this.readExportPage, this.writeRecords, this.failMigration);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [recordsRead, recordsWritten, readingFinished], channels: [exportedPages] };
  }
}
