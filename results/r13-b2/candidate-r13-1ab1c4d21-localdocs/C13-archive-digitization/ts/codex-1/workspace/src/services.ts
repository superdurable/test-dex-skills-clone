import { createHash } from "node:crypto";
import { request } from "undici";

export const boxTimeoutMs = 25 * 60_000;

export type Service = "ocr" | "color-correction";

export interface BoxServices {
  process(service: Service, collectionId: string, boxNumber: number, signal: AbortSignal): Promise<void>;
}

export function digitizationId(collectionId: string): string {
  return `digitization-${createHash("sha256").update(collectionId).digest("hex")}`;
}

export class HttpBoxServices implements BoxServices {
  private readonly baseUrl?: URL;

  constructor(baseUrl?: string) {
    if (!baseUrl) return;
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (!["http:", "https:"].includes(this.baseUrl.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async process(service: Service, collectionId: string, boxNumber: number, signal: AbortSignal): Promise<void> {
    if (!this.baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required to process boxes");
    const response = await request(new URL(`${service}/boxes`, this.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference: `${digitizationId(collectionId)}:${service}:${boxNumber}`,
        collection_id: collectionId,
        box_number: boxNumber,
      }),
      signal,
      headersTimeout: boxTimeoutMs,
      bodyTimeout: boxTimeoutMs,
    });
    if (response.statusCode !== 200) {
      const body = await response.body.text();
      throw new Error(`${service} box ${boxNumber} returned HTTP ${response.statusCode}: ${body.slice(0, 500)}`);
    }

    const result = await response.body.json() as {
      collection_id?: string; box_number?: number; job_number?: string;
    } | null;
    if (!result || result.collection_id !== collectionId || result.box_number !== boxNumber
        || typeof result.job_number !== "string") {
      throw new Error(`${service} returned an invalid result for box ${boxNumber}`);
    }
  }
}
