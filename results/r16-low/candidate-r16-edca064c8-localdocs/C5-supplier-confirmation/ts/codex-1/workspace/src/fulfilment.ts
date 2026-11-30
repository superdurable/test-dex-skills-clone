import { createHash } from "node:crypto";

export class FulfilmentService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/fulfilment/purchase-orders", baseUrl);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
    }
  }

  async handOff(orderNumber: string, cancellationSignal: AbortSignal): Promise<string | undefined> {
    const key = createHash("sha256").update(`fulfilment:${orderNumber}`).digest("hex");
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ purchase_order_number: orderNumber }),
      redirect: "error",
      signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(10_000)]),
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status >= 500 || [408, 425, 429].includes(response.status)) {
        throw new Error(`Fulfilment temporarily failed with HTTP ${response.status}`);
      }
      console.error("Fulfilment rejected purchase order", orderNumber, response.status);
      return undefined;
    }

    const result: unknown = await response.json();
    if (
      !result || typeof result !== "object" ||
      !("purchase_order_number" in result) || result.purchase_order_number !== orderNumber ||
      !("fulfilment_number" in result) ||
      typeof result.fulfilment_number !== "string" || result.fulfilment_number.trim() === ""
    ) {
      throw new Error("Invalid fulfilment response");
    }
    return result.fulfilment_number;
  }
}
