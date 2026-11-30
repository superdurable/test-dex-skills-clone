import http from "node:http";
import https from "node:https";

export const SERVICE_ERROR_OBSOLETE = "obsolete";

export class ServiceError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly outcome?: string,
  ) {
    super(message);
  }
}

/**
 * POST JSON using node:http directly: the approval check can stay silent for hours and
 * fetch (undici) would abort after its 5-minute default headers timeout.
 */
export function postJson(
  url: string,
  payload: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : http;
    const data = JSON.stringify(payload);
    const request = transport.request(
      target,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
        signal: options.signal,
        timeout: 0,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (c: Buffer) => chunks.push(c));
        response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> = {};
          try {
            json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          } catch {
            // non-JSON body handled below by status
          }
          const status = response.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve(json);
          } else {
            const outcome = typeof json.outcome === "string" ? json.outcome : undefined;
            reject(new ServiceError(`${url} -> HTTP ${status}: ${String(json.error ?? text)}`, status, outcome));
          }
        });
      },
    );
    request.on("error", reject);
    request.end(data);
  });
}
