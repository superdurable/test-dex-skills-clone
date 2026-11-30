export interface CatalogRecord {
  record_number: number;
  title: string;
  refers_to_record_number: number | null;
}

export interface ExportPage {
  branch_id: string;
  next_cursor: string | null;
  records: CatalogRecord[];
}

export const PAGE_SIZE = 500;

export class PermanentCatalogError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRecord(value: unknown): value is CatalogRecord {
  return isObject(value) &&
    Number.isSafeInteger(value.record_number) &&
    typeof value.title === "string" &&
    (value.refers_to_record_number === null || Number.isSafeInteger(value.refers_to_record_number));
}

export class CatalogServices {
  private readonly base: URL;

  constructor(baseUrl: string) {
    this.base = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
    if (!["http:", "https:"].includes(this.base.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async fetchPage(branchId: string, cursor: string | null, signal: AbortSignal): Promise<ExportPage> {
    const url = new URL(`old-catalog/branches/${encodeURIComponent(branchId)}/export`, this.base);
    if (cursor !== null) {
      url.searchParams.set("cursor", cursor);
    }
    const page = await this.request(url, "Old catalog export", signal, 70_000);
    if (!isObject(page) || page.branch_id !== branchId ||
        (page.next_cursor !== null && (typeof page.next_cursor !== "string" || page.next_cursor === cursor)) ||
        !Array.isArray(page.records) || page.records.length > PAGE_SIZE || !page.records.every(isRecord) ||
        (page.next_cursor !== null && page.records.length !== PAGE_SIZE)) {
      throw new PermanentCatalogError("Old catalog returned an invalid export page");
    }
    return { branch_id: branchId, next_cursor: page.next_cursor, records: page.records };
  }

  async writeRecord(branchId: string, record: CatalogRecord, signal: AbortSignal): Promise<void> {
    const url = new URL("new-catalog/records", this.base);
    const response = await this.request(url, `New catalog write for record ${record.record_number}`, signal, 10_000, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...record, branch_id: branchId }),
    });
    if (!isObject(response) || response.record_number !== record.record_number ||
        typeof response.catalog_id !== "string") {
      throw new Error(`New catalog returned an invalid acknowledgement for record ${record.record_number}`);
    }
  }

  private async request(
    url: URL, operation: string, signal: AbortSignal, timeoutMs: number, init?: RequestInit,
  ): Promise<unknown> {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message = `${operation} returned HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
        throw new PermanentCatalogError(message);
      }
      throw new Error(message);
    }
    return response.json();
  }
}
