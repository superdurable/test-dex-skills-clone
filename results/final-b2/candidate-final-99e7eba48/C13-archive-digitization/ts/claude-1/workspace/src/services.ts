// Stand-ins for the external OCR and color correction services.
// They return fixed results. The idempotency key lets a real service
// recognize a repeated call for the same box.
export interface BoxResult {
  readonly boxIndex: number;
  readonly result: string;
}

export interface ArchiveServices {
  recognizeText(collectionId: string, boxIndex: number, idempotencyKey: string, signal: AbortSignal): Promise<BoxResult>;
  correctColors(collectionId: string, boxIndex: number, idempotencyKey: string, signal: AbortSignal): Promise<BoxResult>;
}

export const fixedServices: ArchiveServices = {
  async recognizeText(_collectionId, boxIndex) {
    return { boxIndex, result: "ocr-ok" };
  },
  async correctColors(_collectionId, boxIndex) {
    return { boxIndex, result: "color-ok" };
  },
};
