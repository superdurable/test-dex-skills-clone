import http from "node:http";

export type Kind = "ocr" | "color-correction";

export interface BoxRequest {
  readonly reference: string;
  readonly collectionId: string;
  readonly boxNumber: number;
}

/** HTTP client for the provided OCR and color-correction services. */
export class BoxServices {
  public constructor(private readonly baseUrl: string) {}

  /**
   * Processes one box and resolves when the service answers (5-20 minutes).
   * Safe to repeat: the service ignores a repeated reference.
   * Uses node:http because fetch has a 5-minute headers timeout.
   */
  public processBox(kind: Kind, request: BoxRequest, signal: AbortSignal): Promise<void> {
    const url = new URL(kind === "ocr" ? "/ocr/boxes" : "/color-correction/boxes", this.baseUrl);
    const body = JSON.stringify({
      reference: request.reference,
      collection_id: request.collectionId,
      box_number: request.boxNumber,
    });
    return new Promise<void>((resolve, reject) => {
      const req = http.request(
        url,
        { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, signal },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode === 200) {
              resolve();
            } else {
              reject(new Error(`${kind} service answered ${res.statusCode}: ${text.slice(0, 300)}`));
            }
          });
        },
      );
      req.setTimeout(0);
      req.on("error", reject);
      req.end(body);
    });
  }
}
