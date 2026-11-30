// Thin HTTP client for the provided warehouse system (DEX_TEST_SERVICES_URL).
export class WarehouseError extends Error {}

export class WarehouseClient {
  public constructor(private readonly baseUrl: string) {}

  private async call(method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal): Promise<any> {
    const timeout = AbortSignal.timeout(20_000);
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, timeout]),
    });
    const text = await response.text();
    if (!response.ok) {
      // 503 (nothing applied) and 504 (applied, reply lost) are both retried with the same reference.
      throw new WarehouseError(`${method} ${path} -> ${response.status} ${text}`);
    }
    return JSON.parse(text);
  }

  public async stock(warehouse: string, product: string, signal: AbortSignal): Promise<number> {
    const q = new URLSearchParams({ warehouse, product });
    return (await this.call("GET", `/warehouse/stock?${q}`, undefined, signal)).units as number;
  }

  public ledgerNote(
    b: { reference: string; transferId: string; warehouse: string; noteType: "dispatch" | "arrival"; product: string; quantity: number; note?: string },
    signal: AbortSignal,
  ) {
    return this.call("POST", "/warehouse/ledger-notes", {
      reference: b.reference, transfer_id: b.transferId, warehouse: b.warehouse,
      note_type: b.noteType, product: b.product, quantity: b.quantity, ...(b.note ? { note: b.note } : {}),
    }, signal);
  }

  public removeUnits(b: { reference: string; transferId: string; warehouse: string; product: string; quantity: number }, signal: AbortSignal) {
    return this.call("POST", "/warehouse/stock/removals", {
      reference: b.reference, transfer_id: b.transferId, warehouse: b.warehouse, product: b.product, quantity: b.quantity,
    }, signal);
  }

  public addUnits(b: { reference: string; transferId: string; warehouse: string; product: string; quantity: number }, signal: AbortSignal) {
    return this.call("POST", "/warehouse/stock/additions", {
      reference: b.reference, transfer_id: b.transferId, warehouse: b.warehouse, product: b.product, quantity: b.quantity,
    }, signal);
  }

  public reverse(b: { reference: string; originalReference: string; transferId: string }, signal: AbortSignal) {
    return this.call("POST", "/warehouse/reversals", {
      reference: b.reference, original_reference: b.originalReference, transfer_id: b.transferId,
    }, signal);
  }
}
