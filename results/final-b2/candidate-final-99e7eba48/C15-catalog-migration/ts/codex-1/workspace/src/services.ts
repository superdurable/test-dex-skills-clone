export interface CatalogRecord { number: string; title: string }
export interface ExportPage { records: CatalogRecord[]; nextPage: number | null }

// Fixed, deterministic stand-ins. A production export must return the same page
// for the same migration and page number when an attempt is retried.
export async function fetchPage(_branch: string, page: number, _signal: AbortSignal): Promise<ExportPage> {
  if (page === 0) return { records: [{ number: "1", title: "First book" }, { number: "2", title: "Second book" }], nextPage: 1 };
  return { records: [{ number: "3", title: "Third book" }], nextPage: null };
}
export async function writeRecord(_branch: string, _record: CatalogRecord, _reference: string, _signal: AbortSignal): Promise<void> {
  // The real catalog must deduplicate by reference for this migration.
}
