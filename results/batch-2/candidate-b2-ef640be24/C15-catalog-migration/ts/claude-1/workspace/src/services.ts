// Stand-ins for the external services: fixed results, no network.
export interface ExportRecord { readonly title: string }
export interface ExportPage {
  readonly records: readonly ExportRecord[];
  readonly nextCursor: string | null;
}

export interface OldCatalog { fetchPage(branchId: string, cursor: string, signal: AbortSignal): Promise<ExportPage> }
export interface NewCatalog { writeRecord(reference: string, record: ExportRecord, signal: AbortSignal): Promise<void> }

export const PAGE_SIZE = 500;
const FAKE_TOTAL_PAGES = 3;

/** Fixed export: 3 pages (500, 500, 120 records). Cursor is the page number. */
export class FakeOldCatalog implements OldCatalog {
  async fetchPage(branchId: string, cursor: string): Promise<ExportPage> {
    const page = cursor === "" ? 0 : Number(cursor);
    const size = page === FAKE_TOTAL_PAGES - 1 ? 120 : PAGE_SIZE;
    const records = Array.from({ length: size }, (_, i) => ({ title: `${branchId} record ${page * PAGE_SIZE + i}` }));
    return { records, nextCursor: page + 1 < FAKE_TOTAL_PAGES ? String(page + 1) : null };
  }
}

/** Idempotent by reference: a repeated write of the same reference is ignored. */
export class FakeNewCatalog implements NewCatalog {
  readonly written: string[] = [];
  private readonly seen = new Set<string>();
  async writeRecord(reference: string): Promise<void> {
    if (this.seen.has(reference)) return;
    this.seen.add(reference);
    this.written.push(reference);
  }
}
