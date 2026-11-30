export interface CatalogRecord {
  record_number: number;
  title: string;
  refers_to_record_number: number | null;
}

export interface ExportPage {
  records: CatalogRecord[];
  next_cursor: string | null;
}

export class CatalogError extends Error {
  constructor(method: string, path: string, readonly status: number) {
    super(`${method} ${path} returned HTTP ${status}`);
  }

  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && ![408, 425, 429].includes(this.status);
  }
}

export class CatalogServices {
  constructor(private readonly baseUrl: URL) {}

  private async request(
    path: string, signal: AbortSignal, timeoutMs: number, options: RequestInit = {},
  ): Promise<unknown> {
    const response = await fetch(new URL(path, this.baseUrl), {
      ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CatalogError(options.method ?? "GET", path, response.status);
    }
    return response.json();
  }

  async readPage(branchId: string, cursor: string | null, signal: AbortSignal): Promise<ExportPage> {
    const path = `/old-catalog/branches/${encodeURIComponent(branchId)}/export`;
    const query = cursor === null ? "" : `?${new URLSearchParams({ cursor })}`;
    const page = await this.request(path + query, signal, 75_000) as
      (Partial<ExportPage> & { branch_id?: string }) | null;
    if (page?.branch_id !== branchId || !Array.isArray(page.records) || page.records.length > 500 ||
        (page.next_cursor !== null && typeof page.next_cursor !== "string")) {
      throw new Error("The export returned an invalid page");
    }
    for (const record of page.records) {
      if (!record || !Number.isSafeInteger(record.record_number) || typeof record.title !== "string" ||
          (record.refers_to_record_number !== null && !Number.isSafeInteger(record.refers_to_record_number))) {
        throw new Error("The export returned an invalid catalog record");
      }
    }
    return { records: page.records, next_cursor: page.next_cursor };
  }

  async writeRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void> {
    const result = await this.request("/new-catalog/records", signal, 5_000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        record_number: record.record_number,
        branch_id: branchId,
        title: record.title,
        refers_to_record_number: record.refers_to_record_number,
      }),
    }) as { record_number?: number } | null;
    if (result?.record_number !== record.record_number) {
      throw new Error(`Unexpected write acknowledgment for record ${record.record_number}`);
    }
  }
}
