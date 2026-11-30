import { createHash } from "node:crypto";
import { request } from "undici";

export type ServiceKind = "ocr" | "color-correction";
export const BOX_TIMEOUT_MS = 21 * 60_000;

export class BoxServices {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
    if (!["http:", "https:"].includes(this.baseUrl.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async process(kind: ServiceKind, collectionId: string, boxNumber: number, signal: AbortSignal) {
    const reference = createHash("sha256")
      .update(JSON.stringify(["city-archive", kind, collectionId, boxNumber]))
      .digest("hex");

    const { statusCode, body } = await request(new URL(kind + "/boxes", this.baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ reference, collection_id: collectionId, box_number: boxNumber }),
      headersTimeout: BOX_TIMEOUT_MS,
      bodyTimeout: BOX_TIMEOUT_MS,
      signal: AbortSignal.any([signal, AbortSignal.timeout(BOX_TIMEOUT_MS)]),
    });

    const result: unknown = await body.json();
    if (statusCode !== 200) {
      const detail = record(result) && typeof result.error === "string" ? result.error : "";
      throw new Error(`${kind} returned HTTP ${statusCode}${detail ? ": " + detail : ""}`);
    }
    const pagesField = kind === "ocr" ? "pages_recognized" : "pages_cleaned";
    if (!record(result) || result.collection_id !== collectionId ||
        result.box_number !== boxNumber || typeof result.job_number !== "string" ||
        typeof result[pagesField] !== "number") {
      throw new Error(`${kind} returned an invalid result for box ${boxNumber}`);
    }
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
