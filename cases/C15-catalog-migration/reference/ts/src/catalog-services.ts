/** Fake old-catalog export and new-catalog services that return fixed results. */

export const EXPORT_PAGE_SIZE = 500;

export interface CatalogRecord {
  readonly recordNumber: number;
  readonly title: string;
  /** An earlier record this one refers to, such as the series it belongs to. */
  readonly refersToRecordNumber?: number;
}

export interface ExportPage {
  readonly records: readonly CatalogRecord[];
  /** The cursor of the next page; absent on the last page. */
  readonly nextPageCursor?: string;
}

export class FakeOldCatalogExport {
  public constructor(private readonly recordsPerBranch = 1_234) {}

  /**
   * Returns one page of the branch's export; an empty cursor is the first page.
   * The real client sends the request with this client timeout; the fake answers at once.
   */
  public fetchExportPage(branchId: string, pageCursor: string, _timeoutMs: number): ExportPage {
    const pageIndex = pageCursor === "" ? 0 : Number(pageCursor);
    const firstRecordNumber = pageIndex * EXPORT_PAGE_SIZE + 1;
    const lastRecordNumber = Math.min(firstRecordNumber + EXPORT_PAGE_SIZE - 1, this.recordsPerBranch);
    const records: CatalogRecord[] = [];
    for (let recordNumber = firstRecordNumber; recordNumber <= lastRecordNumber; recordNumber++) {
      records.push({
        recordNumber,
        title: `${branchId} title ${recordNumber}`,
        refersToRecordNumber: recordNumber > 1 ? recordNumber - 1 : undefined,
      });
    }
    const hasMore = lastRecordNumber < this.recordsPerBranch;
    return hasMore ? { records, nextPageCursor: String(pageIndex + 1) } : { records };
  }
}

export class FakeNewCatalog {
  /** Writes one record; the real catalog ignores a repeated record number, this fake only prints. */
  public writeRecord(recordNumber: number, record: CatalogRecord): void {
    console.log(`new catalog stored record ${recordNumber}: ${record.title}`);
  }
}
