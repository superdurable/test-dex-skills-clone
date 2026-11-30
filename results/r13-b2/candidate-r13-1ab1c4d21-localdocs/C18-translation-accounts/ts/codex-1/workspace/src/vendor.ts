import { request } from "undici";
import type { Document } from "./domain.js";

export const HOUR_MS = 60 * 60_000;
export const VENDOR_MAX_MS = 6 * HOUR_MS;
const CALL_TIMEOUT_MS = VENDOR_MAX_MS + 60_000;
export const TRANSLATE_STEP_TIMEOUT_MS = CALL_TIMEOUT_MS + 60_000;

export interface VendorResult {
  vendor_job_id: string;
  submission_number: string;
  target_language: string;
  status: "translated";
}

export type Outcome =
  | { status: "translated"; result: VendorResult }
  | { status: "failed"; error: string }
  | { status: "stopped" };

export class Vendor {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/vendor/translations", baseUrl);
  }

  async translate(document: Document, signal: AbortSignal, attempt: number): Promise<Outcome> {
    const { translation_number, ...input } = document;
    const response = await request(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, idempotency_key: translation_number }),
      headersTimeout: CALL_TIMEOUT_MS,
      bodyTimeout: CALL_TIMEOUT_MS,
      signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    if (response.statusCode !== 200) {
      await response.body.dump();
      const error = "Vendor returned HTTP " + response.statusCode;
      // Only a definite rejection on the first attempt rules out an earlier unresolved call.
      if (attempt === 1 && [400, 401, 403, 404, 422].includes(response.statusCode)) {
        return { status: "failed", error };
      }
      throw new Error(error);
    }
    const result = await response.body.json() as Partial<VendorResult> | null;
    if (result?.status !== "translated" || typeof result.vendor_job_id !== "string" ||
        result.submission_number !== document.submission_number ||
        result.target_language !== document.target_language) {
      throw new Error("Vendor returned an invalid translation result");
    }
    return { status: "translated", result: {
      status: result.status,
      vendor_job_id: result.vendor_job_id,
      submission_number: result.submission_number,
      target_language: result.target_language,
    } };
  }
}
