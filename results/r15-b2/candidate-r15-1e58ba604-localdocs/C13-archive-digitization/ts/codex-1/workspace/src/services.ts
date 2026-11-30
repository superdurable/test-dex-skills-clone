import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export type WorkKind = "ocr" | "colorCorrection";

const endpoints: Record<WorkKind, string> = {
  ocr: "ocr/boxes",
  colorCorrection: "color-correction/boxes",
};

export const SERVICE_TIMEOUT_MS = 22 * 60_000;

export class ServiceResponseError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`Service returned HTTP ${status}: ${detail}`);
  }
}

export class BoxServices {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    if (this.baseUrl.protocol !== "http:" && this.baseUrl.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async processBox(
    kind: WorkKind,
    collectionId: string,
    boxNumber: number,
    reference: string,
    cancellationSignal: AbortSignal,
  ): Promise<void> {
    const url = new URL(endpoints[kind], this.baseUrl);
    const payload = JSON.stringify({
      reference,
      collection_id: collectionId,
      box_number: boxNumber,
    });
    const signal = AbortSignal.any([cancellationSignal, AbortSignal.timeout(SERVICE_TIMEOUT_MS)]);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;

    // The provider can take up to 20 minutes before sending response headers.
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = send(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
        signal,
      }, (message) => {
        void (async () => {
          const chunks: Buffer[] = [];
          let responseBytes = 0;
          for await (const chunk of message as AsyncIterable<Buffer>) {
            responseBytes += chunk.length;
            if (responseBytes > 64 * 1024) throw new Error("Box response exceeded 64 KiB");
            chunks.push(chunk);
          }
          resolve({ status: message.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        })().catch(reject);
      });
      request.once("error", reject);
      request.end(payload);
    });

    if (response.status !== 200) {
      let detail = "No error detail";
      try {
        const body = JSON.parse(response.body);
        if (typeof body?.error === "string") detail = body.error.slice(0, 500);
      } catch {
        detail = "Invalid JSON error response";
      }
      throw new ServiceResponseError(response.status, detail);
    }

    const result = JSON.parse(response.body);
    const pagesKey = kind === "ocr" ? "pages_recognized" : "pages_cleaned";
    if (
      result?.collection_id !== collectionId ||
      result.box_number !== boxNumber ||
      typeof result.job_number !== "string" ||
      !Number.isInteger(result[pagesKey]) ||
      result[pagesKey] < 0
    ) {
      throw new Error(`Invalid ${kind} confirmation for box ${boxNumber}`);
    }
  }
}
