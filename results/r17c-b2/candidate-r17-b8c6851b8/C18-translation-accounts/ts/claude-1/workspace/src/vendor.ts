import http from "node:http";

export interface VendorResult {
  readonly vendor_job_id: string;
  readonly submission_number: string;
  readonly target_language: string;
  readonly status: string;
}

/** The vendor rejected the request for good (4xx): repeating it cannot help. */
export class VendorRejectedError extends Error {}

/**
 * Calls the vendor service. A translation can take hours, so this uses node:http, which has
 * no response timeout, instead of fetch (whose default header timeout is 5 minutes).
 */
export function translateAtVendor(
  baseUrl: string,
  body: Record<string, string>,
  signal: AbortSignal,
): Promise<VendorResult> {
  const url = new URL("/vendor/translations", baseUrl);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }, signal },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = response.statusCode ?? 0;
          if (status === 200) {
            try {
              resolve(JSON.parse(text) as VendorResult);
            } catch (error) {
              reject(error);
            }
          } else if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
            reject(new VendorRejectedError(`vendor answered ${status}: ${text}`));
          } else {
            reject(new Error(`vendor answered ${status}: ${text}`));
          }
        });
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}
