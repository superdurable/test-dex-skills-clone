// HTTP access to the provided old/new catalog services (base URL from DEX_TEST_SERVICES_URL).
export interface CatalogRecord {
  readonly record_number: number;
  readonly title: string;
  readonly refers_to_record_number: number | null;
}
export interface ExportPage {
  readonly next_cursor: string | null;
  readonly records: readonly CatalogRecord[];
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

export async function fetchExportPage(branchId: string, cursor: string, signal: AbortSignal): Promise<ExportPage> {
  const query = cursor === "" ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const response = await fetch(`${baseUrl()}/old-catalog/branches/${encodeURIComponent(branchId)}/export${query}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]),
  });
  if (!response.ok) throw new Error(`export page failed: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()) as ExportPage;
}

// The new catalog ignores a repeated write of the same record_number, so this is safe to repeat.
export async function writeNewCatalogRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void> {
  const response = await fetch(`${baseUrl()}/new-catalog/records`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      record_number: record.record_number,
      branch_id: branchId,
      title: record.title,
      refers_to_record_number: record.refers_to_record_number,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!response.ok) throw new Error(`write record ${record.record_number} failed: HTTP ${response.status} ${await response.text()}`);
}
