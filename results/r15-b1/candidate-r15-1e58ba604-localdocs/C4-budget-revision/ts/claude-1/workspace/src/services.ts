import http from "node:http";

export interface ServiceResult {
  readonly status: number;
  readonly body: any;
}

/**
 * POST JSON using node:http so a response that takes hours is not cut off by fetch's
 * default 5-minute headers timeout. `timeoutMs` bounds the whole call; `signal` is the
 * Step's cancellation signal.
 */
export function postJson(path: string, payload: unknown, timeoutMs: number, signal?: AbortSignal): Promise<ServiceResult> {
  const base = process.env.DEX_TEST_SERVICES_URL;
  if (!base) throw new Error("DEX_TEST_SERVICES_URL is not set");
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(payload);
    const request = http.request(
      url,
      { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) }, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body: any = undefined;
          try {
            body = text ? JSON.parse(text) : undefined;
          } catch {
            body = { error: text };
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`call to ${path} timed out after ${timeoutMs} ms`)));
    const onAbort = () => request.destroy(new Error("canceled"));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    request.end(data);
  });
}
