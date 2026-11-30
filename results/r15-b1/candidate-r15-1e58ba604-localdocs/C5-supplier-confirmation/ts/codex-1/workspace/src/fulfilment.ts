import { isObject } from "./order.js";

export class FulfilmentService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(baseUrl);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new TypeError("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
    }
    this.endpoint.pathname = this.endpoint.pathname.replace(/\/$/, "") + "/fulfilment/purchase-orders";
  }

  async handOff(orderNumber: string, signal: AbortSignal): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ purchase_order_number: orderNumber }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Fulfilment returned HTTP ${response.status}`);
    }
    const result: unknown = await response.json();
    if (!isObject(result) || typeof result.fulfilment_number !== "string" ||
        !result.fulfilment_number || result.purchase_order_number !== orderNumber) {
      throw new Error("Fulfilment returned an invalid purchase order response");
    }
    return result.fulfilment_number;
  }
}
