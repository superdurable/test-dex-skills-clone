// Stand-ins for the external OCR and color-correction services. They return
// fixed results and never call a real service. A real service takes 5-20
// minutes per box; the Flow's step timeout is sized for that.

export type DigitizationKind = "ocr" | "color";

export interface BoxResult {
  readonly pages: number;
}

export interface BoxService {
  /** idempotencyKey is stable across retries and restarts of the same box. */
  processBox(collectionId: string, boxNumber: number, idempotencyKey: string, signal: AbortSignal): Promise<BoxResult>;
}

export const fixedOcrService: BoxService = {
  async processBox() {
    return { pages: 300 };
  },
};

export const fixedColorCorrectionService: BoxService = {
  async processBox() {
    return { pages: 300 };
  },
};

export type BoxServices = Readonly<Record<DigitizationKind, BoxService>>;

export const fixedServices: BoxServices = { ocr: fixedOcrService, color: fixedColorCorrectionService };
