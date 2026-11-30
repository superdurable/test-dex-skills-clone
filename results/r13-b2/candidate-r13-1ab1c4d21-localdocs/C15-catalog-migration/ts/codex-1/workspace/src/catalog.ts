export interface CatalogRecord {
  record_number: number;
  title: string;
  refers_to_record_number: number | null;
}

export interface ExportPage {
  records: CatalogRecord[];
  nextCursor: string | null;
}

export class PermanentCatalogError extends Error {}

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object from the catalog service");
  }
  return value as Record<string, unknown>;
}

function recordNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function decodeRecord(value: unknown): CatalogRecord {
  const { record_number, title, refers_to_record_number } = objectValue(value);
  if (!recordNumber(record_number) || typeof title !== "string" ||
      (refers_to_record_number != null && !recordNumber(refers_to_record_number))) {
    throw new Error("Invalid catalog record in export");
  }
  return { record_number, title, refers_to_record_number: refers_to_record_number ?? null };
}

export class CatalogServices {
  constructor(private readonly baseUrl: URL) {}

  async fetchPage(branchId: string, cursor: string | null, signal: AbortSignal): Promise<ExportPage> {
    const url = new URL(`old-catalog/branches/${encodeURIComponent(branchId)}/export`, this.baseUrl);
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    const body = objectValue(await this.request(url, {}, 70_000, signal));
    const { records, next_cursor } = body;
    if (body.branch_id !== branchId || !Array.isArray(records) || records.length > 500 ||
        (next_cursor !== null && (typeof next_cursor !== "string" || next_cursor.length === 0))) {
      throw new Error("Invalid catalog export page");
    }
    return { records: records.map(decodeRecord), nextCursor: next_cursor };
  }

  async writeRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void> {
    const url = new URL("new-catalog/records", this.baseUrl);
    const body = objectValue(await this.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...record, branch_id: branchId }),
    }, 15_000, signal));
    if (body.record_number !== record.record_number || typeof body.catalog_id !== "string") {
      throw new Error(`Invalid write receipt for record ${record.record_number}`);
    }
  }

  private async request(url: URL, options: RequestInit, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message = `Catalog ${options.method ?? "GET"} ${url.pathname} returned HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
        throw new PermanentCatalogError(message);
      }
      throw new Error(message);
    }
    return response.json();
  }
}
