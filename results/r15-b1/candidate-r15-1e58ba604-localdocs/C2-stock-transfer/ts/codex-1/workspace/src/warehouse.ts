import type { MutationStage, Transfer } from "./transfer.js";

const REQUEST_TIMEOUT_MS = 8_000;

export class Warehouse {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL.");
    }
    this.baseUrl = url.href.replace(/\/+$/, "");
  }

  async stock(transfer: Transfer, signal: AbortSignal): Promise<number> {
    const query = new URLSearchParams({ warehouse: transfer.sourceWarehouse, product: transfer.product });
    const result = await this.request("/warehouse/stock?" + query.toString(), signal);
    const units = (result as { units?: unknown } | null)?.units;
    if (typeof units !== "number" || !Number.isSafeInteger(units)) {
      throw new Error("Warehouse returned an invalid stock count.");
    }
    return units;
  }

  async apply(stage: MutationStage, transfer: Transfer, reference: string, signal: AbortSignal): Promise<void> {
    const common = { reference, transfer_id: transfer.transferId, product: transfer.product, quantity: transfer.quantity };
    switch (stage) {
      case "dispatch_note":
        await this.request("/warehouse/ledger-notes", signal, {
          ...common, warehouse: transfer.sourceWarehouse, note_type: "dispatch", note: transfer.note,
        });
        break;
      case "remove_stock":
        await this.request("/warehouse/stock/removals", signal, { ...common, warehouse: transfer.sourceWarehouse });
        break;
      case "arrival_note":
        await this.request("/warehouse/ledger-notes", signal, {
          ...common, warehouse: transfer.destinationWarehouse, note_type: "arrival", note: transfer.note,
        });
        break;
      case "add_stock":
        await this.request("/warehouse/stock/additions", signal, { ...common, warehouse: transfer.destinationWarehouse });
        break;
    }
  }

  async reverse(transferId: string, originalReference: string, signal: AbortSignal): Promise<void> {
    await this.request("/warehouse/reversals", signal, {
      transfer_id: transferId,
      original_reference: originalReference,
      reference: originalReference + ":reverse",
    });
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<unknown> {
    const response = await fetch(this.baseUrl + path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Warehouse ${path.split("?")[0]} returned HTTP ${response.status}.`);
    }
    return response.json();
  }
}
