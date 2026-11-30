import { FulfilmentRejectedError, type FulfilmentGateway } from "./purchase-order-flow.js";

/** Calls the provided fulfilment service; base URL comes from DEX_TEST_SERVICES_URL. */
export class HttpFulfilmentGateway implements FulfilmentGateway {
  public constructor(private readonly baseUrl: string) {}

  public async handOff(poNumber: string, signal: AbortSignal): Promise<string> {
    const response = await fetch(new URL("/fulfilment/purchase-orders", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purchase_order_number: poNumber }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    const body = (await response.json().catch(() => ({}))) as { fulfilment_number?: string; error?: string };
    if (response.ok && typeof body.fulfilment_number === "string") return body.fulfilment_number;
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      throw new FulfilmentRejectedError(body.error ?? `HTTP ${response.status}`);
    }
    throw new Error(`fulfilment service failed: HTTP ${response.status} ${body.error ?? ""}`);
  }
}
