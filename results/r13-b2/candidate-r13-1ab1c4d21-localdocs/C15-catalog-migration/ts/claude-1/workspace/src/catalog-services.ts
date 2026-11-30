// HTTP access to the provided old-catalog export and new-catalog write services.
export interface OldRecord {
  readonly record_number: number;
  readonly title: string;
  readonly refers_to_record_number: number | null;
}
export interface ExportPage {
  readonly branch_id: string;
  readonly next_cursor: string | null;
  readonly records: readonly OldRecord[];
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

export async function fetchExportPage(branchId: string, cursor: string | null, signal: AbortSignal): Promise<ExportPage> {
  const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const response = await fetch(`${baseUrl()}/old-catalog/branches/${encodeURIComponent(branchId)}/export${query}`, { signal });
  if (!response.ok) throw new Error(`export page failed: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()) as ExportPage;
}

// The new catalog ignores a repeated record_number, so this write is safe to repeat.
export async function writeNewRecord(branchId: string, record: OldRecord, signal: AbortSignal): Promise<void> {
  const response = await fetch(`${baseUrl()}/new-catalog/records`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      record_number: record.record_number,
      branch_id: branchId,
      title: record.title,
      refers_to_record_number: record.refers_to_record_number,
    }),
    signal,
  });
  if (!response.ok) throw new Error(`new catalog write of ${record.record_number} failed: HTTP ${response.status} ${await response.text()}`);
}
