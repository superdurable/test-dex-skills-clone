import http from "node:http";
import https from "node:https";

export interface VendorRequest {
  idempotency_key: string;
  account: string;
  submission_number: string;
  customer_id: string;
  document_name: string;
  target_language: string;
}
export interface VendorResponse {
  vendor_job_id: string;
  submission_number: string;
  target_language: string;
  status: string;
}

export class VendorError extends Error {
  constructor(message: string, readonly httpStatus: number, readonly permanent: boolean) {
    super(message);
  }
}

/** One translation call; the vendor answers within 6 hours. node:http has no response timeout (fetch has a 5 min header timeout). */
export function translate(baseUrl: string, body: VendorRequest, signal: AbortSignal): Promise<VendorResponse> {
  const url = new URL("/vendor/translations", baseUrl);
  const payload = JSON.stringify(body);
  const lib = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        agent: new lib.Agent({ keepAlive: true, keepAliveMsecs: 30_000 }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const code = res.statusCode ?? 0;
          if (code === 200) {
            try {
              resolve(JSON.parse(text) as VendorResponse);
            } catch {
              reject(new VendorError(`unparsable vendor response: ${text.slice(0, 200)}`, code, false));
            }
            return;
          }
          const permanent = code >= 400 && code < 500 && code !== 408 && code !== 409 && code !== 429;
          reject(new VendorError(`vendor HTTP ${code}: ${text.slice(0, 300)}`, code, permanent));
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}
