export class FulfilmentService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/fulfilment/purchase-orders", baseUrl);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  async handOff(purchaseOrderNumber: string, cancellationSignal: AbortSignal): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ purchase_order_number: purchaseOrderNumber }),
      signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Fulfilment returned HTTP ${response.status}`);
    }

    const result = await response.json() as {
      fulfilment_number?: unknown;
      purchase_order_number?: unknown;
    } | null;
    if (
      result?.purchase_order_number !== purchaseOrderNumber ||
      typeof result.fulfilment_number !== "string" ||
      !result.fulfilment_number.trim()
    ) {
      throw new Error("Invalid fulfilment response");
    }
    return result.fulfilment_number;
  }
}
