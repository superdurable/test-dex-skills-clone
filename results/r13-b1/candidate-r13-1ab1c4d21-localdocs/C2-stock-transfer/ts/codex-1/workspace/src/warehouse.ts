import type { WarehouseStage } from "./transfer.js";
import type { Transfer } from "./warehouse-transfer-flow.js";

const requestTimeoutMs = 10_000;

export class WarehouseRequestError extends Error {}

export class Warehouse {
  constructor(private readonly baseUrl: URL) {}

  async readUnits(transfer: Transfer, signal: AbortSignal): Promise<number> {
    const query = new URLSearchParams({
      warehouse: transfer.sourceWarehouse,
      product: transfer.product,
    });
    const response = await this.request(`/warehouse/stock?${query}`, signal);
    const stock = await response.json() as { units?: unknown } | null;
    if (typeof stock?.units !== "number" || !Number.isSafeInteger(stock.units)) {
      throw new WarehouseRequestError("Warehouse returned an invalid stock quantity");
    }
    return stock.units;
  }

  async perform(
    stage: WarehouseStage,
    transfer: Transfer,
    transferId: string,
    reference: string,
    signal: AbortSignal,
  ): Promise<void> {
    const common = {
      reference,
      transfer_id: transferId,
      product: transfer.product,
      quantity: transfer.quantity,
    };

    switch (stage) {
      case "dispatch_note":
      case "arrival_note": {
        const dispatch = stage === "dispatch_note";
        await this.post("/warehouse/ledger-notes", {
          ...common,
          warehouse: dispatch ? transfer.sourceWarehouse : transfer.destinationWarehouse,
          note_type: dispatch ? "dispatch" : "arrival",
          note: transfer.note,
        }, signal);
        break;
      }
      case "remove_stock":
        await this.post("/warehouse/stock/removals", {
          ...common,
          warehouse: transfer.sourceWarehouse,
        }, signal);
        break;
      case "add_stock":
        await this.post("/warehouse/stock/additions", {
          ...common,
          warehouse: transfer.destinationWarehouse,
        }, signal);
        break;
    }
  }

  async reverse(transferId: string, originalReference: string, signal: AbortSignal): Promise<void> {
    await this.post("/warehouse/reversals", {
      transfer_id: transferId,
      original_reference: originalReference,
      reference: `${originalReference}:reverse`,
    }, signal);
  }

  private async post(path: string, body: object, signal: AbortSignal): Promise<void> {
    const response = await this.request(path, signal, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await response.arrayBuffer();
  }

  private async request(path: string, signal: AbortSignal, init?: RequestInit): Promise<Response> {
    const response = await fetch(new URL(path, this.baseUrl), {
      ...init,
      headers: { Accept: "application/json", ...init?.headers },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new WarehouseRequestError(`Warehouse request failed with HTTP ${response.status}`);
    }
    return response;
  }
}
