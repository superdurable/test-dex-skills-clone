// Replace these deterministic stand-ins with the catalog systems' adapters.
export interface CatalogRecord { number: string; title: string }
export interface Page { records: CatalogRecord[]; nextPage: number | null }
export interface CatalogServices {
  fetchPage(branch: string, page: number, signal: AbortSignal): Promise<Page>;
  writeRecord(branch: string, record: CatalogRecord, reference: string, signal: AbortSignal): Promise<void>;
}
export const fixedServices: CatalogServices = {
  async fetchPage(_branch, page, _signal) {
    return page === 0
      ? { records: [{ number: '1', title: 'First book' }, { number: '2', title: 'Second book' }, { number: '3', title: 'Third book' }], nextPage: null }
      : { records: [], nextPage: null };
  },
  async writeRecord(_branch, _record, _reference, _signal) { /* fixed success */ },
};
