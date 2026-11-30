import {
  Attribute, Channel, StepList, StepMovement, Timer, Wait,
  deadEnd, doubleCodec, forceFail, goTo, goToMany, gracefulComplete,
  jsonCodec, voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { CatalogServices, PermanentCatalogError } from "./catalog.js";
import type { ExportSpool } from "./spool.js";

export interface MigrationIdentity {
  migrationNumber: string;
  branchId: string;
}

interface ReadProgress {
  pagesRead: number;
  recordsRead: number;
  exportComplete: boolean;
}

interface ReadPosition {
  pageNumber: number;
  cursor: string | null;
}

interface WritePosition {
  pageNumber: number;
  offset: number;
  recordCount: number;
}

export const migrationIdentity = new Attribute("migration", jsonCodec<MigrationIdentity>());
export const readProgress = new Attribute("read-progress", jsonCodec<ReadProgress>());
export const recordsWritten = new Attribute("records-written", doubleCodec);

const exportAdvanced = new Channel("export-advanced", doubleCodec);

function getIdentity(context: Context): MigrationIdentity {
  const identity = migrationIdentity.get(context);
  if (!identity) throw new Error("Migration identity is missing");
  return identity;
}

// dex:group group-id:migration group-label:"Migration"
// dex:explanation text:"Starts the export reader and the ordered catalog writer together."
class StartMigration implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "StartMigration"; }

  execute(): StepDecision {
    return goToMany(
      StepMovement.of(ReadExportPage, { pageNumber: 0, cursor: null }),
      StepMovement.of(AwaitExportPage, 0),
    );
  }
}

// dex:group group-id:export group-label:"Read export"
// dex:explanation text:"Fetches and stages the next export page, then commits read progress."
class ReadExportPage implements Step<ReadPosition> {
  constructor(private readonly catalogs: CatalogServices, private readonly spool: ExportSpool) {}

  getStepType(): string { return "ReadExportPage"; }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 90_000, heartbeatTimeoutMs: 90_000 };
  }

  async execute(context: AsyncContext, input: ReadPosition): Promise<StepDecision> {
    const { pageNumber, cursor } = input;
    const { branchId } = getIdentity(context);
    const before = readProgress.get(context)?.recordsRead ?? 0;
    let manifest = this.spool.findPage(context.runId, pageNumber);
    if (!manifest) {
      try {
        const page = await this.catalogs.fetchPage(branchId, cursor, context.cancellationSignal);
        context.cancellationSignal.throwIfAborted();
        if (before + page.records.length > 2_000_000) {
          return forceFail("Branch export exceeded 2,000,000 records");
        }
        if (cursor !== null && page.nextCursor === cursor) {
          return forceFail("Branch export repeated its current cursor");
        }
        manifest = this.spool.stagePage(context.runId, pageNumber, cursor, page);
      } catch (error) {
        if (error instanceof PermanentCatalogError) return forceFail(error.message);
        throw error;
      }
    }
    if (manifest.request_cursor !== cursor) return forceFail("Staged export cursor does not match");

    const endOfExport = manifest.next_cursor === null;
    readProgress.set(context, {
      pagesRead: pageNumber + 1,
      recordsRead: before + manifest.record_count,
      exportComplete: endOfExport,
    });
    // One reader publishes a coalesced wake-up. A timer covers the race with its consumption.
    if (exportAdvanced.size(context) === 0) exportAdvanced.publish(context, pageNumber);
    if (endOfExport) return deadEnd();
    return goTo(ReadExportPage, { pageNumber: pageNumber + 1, cursor: manifest.next_cursor });
  }
}

// dex:group group-id:import group-label:"Write catalog"
// dex:explanation text:"Waits for the next committed page or completes after the final page has been written."
class AwaitExportPage implements Step<number> {
  readonly inputCodec = doubleCodec;

  constructor(private readonly spool: ExportSpool) {}

  getStepType(): string { return "AwaitExportPage"; }

  waitFor(context: Context, pageNumber: number): Wait {
    const progress = readProgress.get(context);
    if (progress && (progress.pagesRead > pageNumber || progress.exportComplete)) {
      return Wait.skipImmediately();
    }
    return Wait.anyOf(exportAdvanced.forOne(), Timer.byDuration(1_000));
  }

  execute(context: Context, pageNumber: number): StepDecision {
    // This Step only starts after the previous page's final write count has committed.
    if (pageNumber > 0) this.spool.discardRecords(context.runId, pageNumber - 1);

    const progress = readProgress.get(context);
    if (progress && progress.pagesRead > pageNumber) {
      const page = this.spool.findPage(context.runId, pageNumber);
      if (!page) return forceFail(`Staged export page ${pageNumber} is missing`);
      if (page.record_count === 0) return goTo(AwaitExportPage, pageNumber + 1);
      return goTo(WriteCatalogRecord, { pageNumber, offset: 0, recordCount: page.record_count });
    }
    if (progress?.exportComplete) {
      const written = recordsWritten.get(context);
      if (written !== progress.recordsRead) return forceFail("Migration counts do not agree");
      return gracefulComplete({ ...getIdentity(context), recordsRead: progress.recordsRead, recordsWritten: written });
    }
    return goTo(AwaitExportPage, pageNumber);
  }
}

// dex:group group-id:import group-label:"Write catalog"
// dex:explanation text:"Writes one record and commits progress before allowing the next record to be sent."
class WriteCatalogRecord implements Step<WritePosition> {
  constructor(private readonly catalogs: CatalogServices, private readonly spool: ExportSpool) {}

  getStepType(): string { return "WriteCatalogRecord"; }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 25_000 };
  }

  async execute(context: AsyncContext, input: WritePosition): Promise<StepDecision> {
    const { pageNumber, offset, recordCount } = input;
    const record = this.spool.getRecord(context.runId, pageNumber, offset);
    if (!record) return forceFail(`Staged record at page ${pageNumber}, offset ${offset} is missing`);
    try {
      await this.catalogs.writeRecord(getIdentity(context).branchId, record, context.cancellationSignal);
    } catch (error) {
      if (error instanceof PermanentCatalogError) return forceFail(error.message);
      throw error;
    }
    recordsWritten.set(context, recordsWritten.get(context) + 1);
    if (offset + 1 < recordCount) return goTo(WriteCatalogRecord, { ...input, offset: offset + 1 });
    return goTo(AwaitExportPage, pageNumber + 1);
  }
}

export class CatalogMigration implements Flow<void> {
  private readonly start = new StartMigration();
  private readonly reader: ReadExportPage;
  private readonly awaitPage: AwaitExportPage;
  private readonly writer: WriteCatalogRecord;

  constructor(catalogs: CatalogServices, spool: ExportSpool) {
    this.reader = new ReadExportPage(catalogs, spool);
    this.awaitPage = new AwaitExportPage(spool);
    this.writer = new WriteCatalogRecord(catalogs, spool);
  }

  getFlowType(): string { return "CatalogMigration"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.start).otherSteps(this.reader, this.awaitPage, this.writer);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [migrationIdentity, readProgress, recordsWritten], channels: [exportAdvanced] };
  }
}
