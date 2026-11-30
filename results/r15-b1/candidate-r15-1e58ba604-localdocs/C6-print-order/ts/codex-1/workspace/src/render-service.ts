import type { Order, Photo, RenderResult } from "./print-order-flow.js";

const RENDER_REQUEST_TIMEOUT_MS = 305_000;

export class RenderService {
  private readonly endpoint: URL;

  public constructor(baseUrl: string) {
    this.endpoint = new URL("/render/photos", baseUrl);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  public async render(
    orderNumber: Order["order_number"],
    photo: Photo,
    cancellation: AbortSignal,
  ): Promise<RenderResult> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ order_number: orderNumber, ...photo }),
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(RENDER_REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Render service returned HTTP ${response.status} for photo ${photo.photo_id}`);
    }

    const result: unknown = await response.json();
    if (
      typeof result !== "object" ||
      result === null ||
      !("photo_id" in result) ||
      result.photo_id !== photo.photo_id ||
      !("rendered_file" in result) ||
      typeof result.rendered_file !== "string" ||
      !result.rendered_file.trim()
    ) {
      throw new Error(`Render service returned an invalid result for photo ${photo.photo_id}`);
    }
    return { photo_id: photo.photo_id, rendered_file: result.rendered_file };
  }
}
