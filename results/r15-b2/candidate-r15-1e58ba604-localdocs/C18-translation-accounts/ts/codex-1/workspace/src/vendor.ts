import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type Job, type VendorOutcome, type VendorResult, vendorCallMs } from "./model.js";

export class TranslationVendor {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(baseUrl.replace(/\/$/, "") + "/vendor/translations");
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new TypeError("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async translate(job: Job, cancellationSignal: AbortSignal): Promise<VendorOutcome> {
    const body = JSON.stringify({
      idempotency_key: job.translationNumber,
      account: job.account,
      submission_number: job.submissionNumber,
      customer_id: job.customerId,
      document_name: job.documentName,
      target_language: job.targetLanguage,
    });
    const request = this.endpoint.protocol === "https:" ? httpsRequest : httpRequest;
    // An absolute deadline also covers the time spent connecting and waiting for headers.
    const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(vendorCallMs + 5_000)]);
    return new Promise((resolve, reject) => {
      const call = request(this.endpoint, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          data += chunk;
          if (data.length > 64 * 1024) response.destroy(new Error("Vendor response is too large"));
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            const value = JSON.parse(data) as Partial<VendorResult> & { error?: unknown };
            if (response.statusCode !== 200) {
              const detail = typeof value?.error === "string" ? `: ${value.error.slice(0, 500)}` : "";
              resolve({ error: `Vendor returned HTTP ${response.statusCode}${detail}` });
            } else if (typeof value?.vendor_job_id === "string" && value.vendor_job_id &&
                       value.status === "translated" && value.submission_number === job.submissionNumber &&
                       value.target_language === job.targetLanguage) {
              resolve({ result: {
                vendor_job_id: value.vendor_job_id,
                submission_number: value.submission_number,
                target_language: value.target_language,
                status: value.status,
              } });
            } else {
              resolve({ error: "Vendor returned an invalid translation result" });
            }
          } catch {
            resolve({ error: `Vendor returned invalid JSON (HTTP ${response.statusCode})` });
          }
        });
      });
      call.on("error", reject);
      call.end(body);
    });
  }
}
