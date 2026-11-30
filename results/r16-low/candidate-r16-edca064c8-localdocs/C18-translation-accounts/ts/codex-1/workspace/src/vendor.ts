import { request } from "undici";
import { vendorTimeoutMs, type TranslationOrder, type VendorResult } from "./model.js";

export type VendorOutcome = { result: VendorResult } | { error: string };

export class TranslationVendor {
  private readonly endpoint: URL;

  constructor(baseUrl: URL) {
    this.endpoint = new URL("/vendor/translations", baseUrl);
  }

  async translate(order: TranslationOrder, cancellation: AbortSignal): Promise<VendorOutcome> {
    const { translation_number, ...document } = order;
    const response = await request(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...document, idempotency_key: translation_number }),
      headersTimeout: vendorTimeoutMs,
      bodyTimeout: vendorTimeoutMs,
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(vendorTimeoutMs)]),
    });

    const body = await response.body.json() as Partial<VendorResult> | null;
    if (response.statusCode === 200 && body?.status === "translated" &&
        typeof body.vendor_job_id === "string" &&
        body.submission_number === order.submission_number &&
        body.target_language === order.target_language) {
      return {
        result: {
          vendor_job_id: body.vendor_job_id,
          submission_number: body.submission_number,
          target_language: body.target_language,
          status: body.status,
        },
      };
    }
    if (response.statusCode >= 400 && response.statusCode < 500 &&
        ![408, 409, 425, 429].includes(response.statusCode)) {
      return { error: `Vendor rejected the document with HTTP ${response.statusCode}` };
    }
    throw new Error(`Unconfirmed vendor outcome (HTTP ${response.statusCode})`);
  }
}
