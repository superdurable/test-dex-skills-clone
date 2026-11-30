// Stand-ins for the two external systems. They return fixed results and call nothing real.

export const PAGE_SIZE = 500;

export interface CatalogRecord {
  /** Record number in the old catalog; the new catalog uses it as the idempotency reference. */
  readonly recordNumber: number;
  readonly title: string;
}

export interface ExportPage {
  readonly records: CatalogRecord[];
  /** Cursor for the next page; undefined on the last page. */
  readonly nextCursor?: string;
}

/** Old catalog export: pages of 500, each fetch may take up to a minute. */
export interface OldCatalogExport {
  fetchPage(branchId: string, cursor: string | undefined, signal: AbortSignal): Promise<ExportPage>;
}

/** New catalog: one record per call, ordered, idempotent per recordNumber. */
export interface NewCatalog {
  writeRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void>;
}

/** Fixed result: a branch with `totalRecords` records; the cursor is the next record number. */
export function fakeOldCatalogExport(totalRecords = 1_234): OldCatalogExport {
  return {
    async fetchPage(_branchId, cursor) {
      const first = cursor === undefined ? 1 : Number(cursor);
      const last = Math.min(first + PAGE_SIZE - 1, totalRecords);
      const records: CatalogRecord[] = [];
      for (let n = first; n <= last; n++) records.push({ recordNumber: n, title: `Title ${n}` });
      return last < totalRecords ? { records, nextCursor: String(last + 1) } : { records };
    },
  };
}

export function fakeNewCatalog(): NewCatalog {
  return { async writeRecord() {} };
}
