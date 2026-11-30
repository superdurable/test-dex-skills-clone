import type { Stage, Transfer } from "./transfer.js";

const endpoints: Record<Stage, string> = {
  dispatch: "ledger-notes",
  remove: "stock/removals",
  arrival: "ledger-notes",
  add: "stock/additions",
};

export class Warehouse {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  }

  async stock(transfer: Transfer, signal: AbortSignal): Promise<number> {
    const url = new URL("warehouse/stock", this.baseUrl);
    url.search = new URLSearchParams({
      warehouse: transfer.sourceWarehouse,
      product: transfer.product,
    }).toString();
    const response = await this.request(url, { signal });
    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || !("units" in data) ||
        typeof data.units !== "number" || !Number.isSafeInteger(data.units)) {
      throw new Error("Warehouse returned an invalid stock count");
    }
    return data.units;
  }

  async perform(transferId: string, transfer: Transfer, stage: Stage, signal: AbortSignal): Promise<void> {
    const source = stage === "dispatch" || stage === "remove";
    const ledger = stage === "dispatch" || stage === "arrival";
    await this.post(endpoints[stage], {
      reference: this.reference(transferId, stage),
      transfer_id: transferId,
      warehouse: source ? transfer.sourceWarehouse : transfer.destinationWarehouse,
      product: transfer.product,
      quantity: transfer.quantity,
      ...(ledger ? { note_type: stage, note: transfer.note } : {}),
    }, signal);
  }

  async reverse(transferId: string, stage: Stage, signal: AbortSignal): Promise<void> {
    const original = this.reference(transferId, stage);
    await this.post("reversals", {
      reference: `${original}:reverse`,
      original_reference: original,
      transfer_id: transferId,
    }, signal);
  }

  private reference(transferId: string, stage: Stage): string {
    return `warehouse-transfer:${transferId}:${stage}`;
  }

  private async post(path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const response = await this.request(new URL(`warehouse/${path}`, this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    await response.arrayBuffer();
  }

  private async request(url: URL, init: RequestInit): Promise<Response> {
    const response = await fetch(url, { ...init, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${init.method ?? "GET"} ${url.pathname} returned HTTP ${response.status}`);
    }
    return response;
  }
}
