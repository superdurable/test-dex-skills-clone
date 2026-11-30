import { asRecord, type Photo, type RenderResult } from "./order.js";

export class RenderService {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/render/photos", baseUrl);
  }

  async render(orderNumber: string, photo: Photo, signal: AbortSignal): Promise<RenderResult> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ order_number: orderNumber, ...photo }),
      signal,
    });
    const body = asRecord(await response.json());
    if (!response.ok) {
      throw new Error(`Render HTTP ${response.status}: ${body?.error ?? "request failed"}`);
    }
    if (body?.photo_id !== photo.photo_id || typeof body.rendered_file !== "string" || !body.rendered_file) {
      throw new Error(`Invalid render result for photo ${photo.photo_id}`);
    }
    return { photo_id: photo.photo_id, rendered_file: body.rendered_file };
  }
}
