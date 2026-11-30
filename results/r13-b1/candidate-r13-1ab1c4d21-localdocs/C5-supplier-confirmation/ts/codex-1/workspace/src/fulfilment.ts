import { createHash } from "node:crypto";

export class FulfilmentRejectedError extends Error {}

export class FulfilmentService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(baseUrl);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP URL");
    }
    this.endpoint.pathname = this.endpoint.pathname.replace(/\/$/, "") + "/fulfilment/purchase-orders";
  }

  async handoff(number: string, cancellation: AbortSignal): Promise<string> {
    const key = createHash("sha256").update(`purchase-order-fulfilment:${number}`).digest("hex");
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ purchase_order_number: number }),
      redirect: "error",
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]),
    });

    if (!response.ok) {
      const detail = `Fulfilment returned HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`;
      if (response.status >= 400 && response.status < 500 &&
          response.status !== 408 && response.status !== 429) {
        throw new FulfilmentRejectedError(detail);
      }
      throw new Error(detail);
    }

    const body = await response.json() as Record<string, unknown> | null;
    if (body?.purchase_order_number !== number ||
        typeof body.fulfilment_number !== "string" || !body.fulfilment_number.trim()) {
      throw new Error("Fulfilment returned an invalid receipt");
    }
    return body.fulfilment_number;
  }
}
