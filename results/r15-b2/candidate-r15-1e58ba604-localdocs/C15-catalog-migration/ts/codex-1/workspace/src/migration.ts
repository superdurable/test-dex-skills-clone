import {
  Attribute, ChannelMap, StepList, StepMovement, Wait, booleanCodec, deadEnd, doubleCodec,
  forceFail, goTo, goToMany, gracefulComplete, jsonCodec, voidCodec,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions } from "@superdurable/dex";
import { PermanentCatalogError } from "./catalog.js";
import type { CatalogServices } from "./catalog.js";
import type { PageSpool } from "./spool.js";

export interface MigrationRequest {
  migrationNumber: string;
  branchId: string;
}

export interface MigrationResult extends MigrationRequest {
  recordsRead: number;
  recordsWritten: number;
}

export function parseMigrationRequest(value: unknown): MigrationRequest {
  const request = value as Partial<MigrationRequest> | null;
  if (typeof request?.migrationNumber !== "string" || !request.migrationNumber.trim() ||
      typeof request.branchId !== "string" || !request.branchId.trim() ||
      request.branchId === "." || request.branchId === "..") {
    throw new TypeError("A migration number and valid branch ID are required");
  }
  return { migrationNumber: request.migrationNumber, branchId: request.branchId };
}

const migrationRequestCodec = jsonCodec<MigrationRequest>({
  typeName: "MigrationRequest",
  decode: parseMigrationRequest,
});

interface ExportPosition {
  pageNumber: number;
  cursor: string | null;
}

interface WritePosition {
  pageNumber: number;
  offset: number;
}

export interface MigrationServices {
  catalog: CatalogServices;
  spool: PageSpool;
}

type MigrationWorkerServices = () => MigrationServices;

const maxRecords = 2_000_000;
// The maximum backlog is 501 messages per lane, below Dex's 1,000-message limit.
function pageLane(pageNumber: number): string {
  return String(pageNumber % 8);
}

export const migrationIdentity = new Attribute("migration-identity", migrationRequestCodec);
export const recordsRead = new Attribute("records-read", doubleCodec);
export const recordsWritten = new Attribute("records-written", doubleCodec);
export const exportFinished = new Attribute("export-finished", booleanCodec);
const readyPages = new ChannelMap("ready-pages", doubleCodec);

function identity(context: Context): MigrationRequest {
  const value = migrationIdentity.get(context);
  if (value === undefined) {
    throw new Error("Migration identity is missing");
  }
  return value;
}

// dex:group group-id:start group-label:"Start migration"
// dex:explanation text:"Start the export reader and the ordered writer."
class BeginMigration implements Step<MigrationRequest> {
  readonly inputCodec = migrationRequestCodec;

  getStepType(): string { return "BeginMigration"; }

  execute(context: Context, request: MigrationRequest): StepDecision {
    migrationIdentity.set(context, request);
    return goToMany(
      StepMovement.of(FetchExportPage, { pageNumber: 0, cursor: null }),
      StepMovement.of(AwaitExportPage, { pageNumber: 0 }),
    );
  }
}

// dex:group group-id:export group-label:"Read legacy export"
// dex:explanation text:"Stage each page durably and release it to the writer while fetching continues."
class FetchExportPage implements Step<ExportPosition> {
  constructor(private readonly services: MigrationWorkerServices) {}

  getStepType(): string { return "FetchExportPage"; }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 85_000, heartbeatTimeoutMs: 85_000, executeDurability: "sync" };
  }

  async execute(context: Context, { pageNumber, cursor }: ExportPosition): Promise<StepDecision> {
    const services = this.services;
    const { catalog, spool } = services();
    let page = spool.find(context.runId, pageNumber);
    if (page === undefined) {
      try {
        page = await catalog.fetchPage(identity(context).branchId, cursor, context.cancellationSignal);
      } catch (error) {
        if (error instanceof PermanentCatalogError) return forceFail(error.message);
        throw error;
      }
      context.cancellationSignal.throwIfAborted();
      page = spool.save(context.runId, pageNumber, page);
    }

    const count = recordsRead.get(context) + page.records.length;
    if (count > maxRecords) {
      return forceFail("Old catalog export exceeds the 2,000,000-record branch limit");
    }
    recordsRead.set(context, count);
    readyPages.publish(context, pageLane(pageNumber), pageNumber);
    if (page.next_cursor === null) {
      exportFinished.set(context, true);
      return deadEnd();
    }
    return goTo(FetchExportPage, { pageNumber: pageNumber + 1, cursor: page.next_cursor });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Wait for the next page in export order."
class AwaitExportPage implements Step<{ pageNumber: number }> {
  getStepType(): string { return "AwaitExportPage"; }

  waitFor(_context: Context, { pageNumber }: { pageNumber: number }): Wait {
    return Wait.until(readyPages.forOne(pageLane(pageNumber)));
  }

  execute(context: Context, { pageNumber }: { pageNumber: number }): StepDecision {
    const [readyPage] = readyPages.results(context, pageLane(pageNumber));
    if (readyPage !== pageNumber) {
      return forceFail(`Expected export page ${pageNumber}, received ${readyPage}`);
    }
    return goTo(WriteCatalogRecord, { pageNumber, offset: 0 });
  }
}

// dex:group group-id:write group-label:"Write new catalog"
// dex:explanation text:"Acknowledge and checkpoint one destination write before advancing to the next record."
class WriteCatalogRecord implements Step<WritePosition> {
  constructor(private readonly services: MigrationWorkerServices) {}

  getStepType(): string { return "WriteCatalogRecord"; }

  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 20_000, heartbeatTimeoutMs: 20_000, executeDurability: "sync" };
  }

  async execute(context: Context, { pageNumber, offset }: WritePosition): Promise<StepDecision> {
    const services = this.services;
    const { catalog, spool } = services();
    const page = spool.get(context.runId, pageNumber);
    const record = page.records[offset];
    if (record !== undefined) {
      try {
        await catalog.writeRecord(page.branch_id, record, context.cancellationSignal);
      } catch (error) {
        if (error instanceof PermanentCatalogError) return forceFail(error.message);
        throw error;
      }
      recordsWritten.set(context, recordsWritten.get(context) + 1);
    }

    if (offset + 1 < page.records.length) {
      return goTo(WriteCatalogRecord, { pageNumber, offset: offset + 1 });
    }
    if (page.next_cursor === null) {
      return goTo(ReportMigration, undefined);
    }
    return goTo(AwaitExportPage, { pageNumber: pageNumber + 1 });
  }
}

// dex:group group-id:report group-label:"Finish migration"
// dex:explanation text:"Complete only after export ends and the acknowledged write count matches the read count."
class ReportMigration implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "ReportMigration"; }

  execute(context: Context): StepDecision {
    const read = recordsRead.get(context);
    const written = recordsWritten.get(context);
    if (!exportFinished.get(context) || read !== written) {
      return forceFail(`Migration counts did not reconcile: read ${read}, wrote ${written}`);
    }
    const output: MigrationResult = { ...identity(context), recordsRead: read, recordsWritten: written };
    return gracefulComplete(output);
  }
}

export class CatalogMigration implements Flow<MigrationRequest> {
  private readonly begin = new BeginMigration();
  private readonly fetchPage: FetchExportPage;
  private readonly awaitPage = new AwaitExportPage();
  private readonly writeRecord: WriteCatalogRecord;
  private readonly report = new ReportMigration();

  constructor(services: MigrationWorkerServices) {
    this.fetchPage = new FetchExportPage(services);
    this.writeRecord = new WriteCatalogRecord(services);
  }

  getFlowType(): string { return "CatalogMigration"; }

  getSteps(): StepList<MigrationRequest> {
    return StepList.startStep(this.begin).otherSteps(this.fetchPage, this.awaitPage, this.writeRecord, this.report);
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [migrationIdentity, recordsRead, recordsWritten, exportFinished],
      channels: [readyPages],
    };
  }
}
