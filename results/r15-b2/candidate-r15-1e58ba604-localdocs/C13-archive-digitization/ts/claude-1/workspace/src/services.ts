import http from "node:http";

export type Kind = "ocr" | "color";

export class PermanentServiceError extends Error {}

const PATHS: Record<Kind, string> = { ocr: "/ocr/boxes", color: "/color-correction/boxes" };

/** Stable reference: the same box of the same collection and kind always sends the same one. */
export function boxReference(collectionId: string, kind: Kind, box: number): string {
  return `${collectionId}:${kind}:${box}`;
}

/**
 * Processes one box. Waits for the answer (5-20 minutes documented) with no client-side timeout
 * other than cancellation. Node's fetch has a 5 minute headers timeout, so use node:http.
 * Permanent 4xx answers throw PermanentServiceError; everything else throws a plain Error (retried).
 */
export function processBox(
  kind: Kind, collectionId: string, box: number, signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const base = process.env.DEX_TEST_SERVICES_URL;
  if (!base) throw new Error("DEX_TEST_SERVICES_URL is not set");
  const url = new URL(PATHS[kind], base);
  const body = JSON.stringify({
    reference: boxReference(collectionId, kind, box), collection_id: collectionId, box_number: box,
  });
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: "POST", signal, agent: new http.Agent({ keepAlive: false }),
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const status = res.statusCode ?? 0;
        if (status === 200) {
          try { resolve(JSON.parse(text)); } catch { reject(new Error("invalid JSON from service")); }
          return;
        }
        const message = `${kind} service answered ${status}: ${text.slice(0, 300)}`;
        const permanent = [400, 401, 402, 403, 404, 422].includes(status);
        reject(permanent ? new PermanentServiceError(message) : new Error(message));
      });
    });
    req.setTimeout(0);
    req.on("error", reject);
    req.end(body);
  });
}
