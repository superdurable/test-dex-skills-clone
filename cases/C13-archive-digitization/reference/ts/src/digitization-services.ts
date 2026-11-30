/**
 * Fake OCR and color correction services that return fixed results.
 * The real clients take a client timeout for each call; the fakes answer at once and ignore it.
 */

export interface BoxWorkResult {
  readonly pagesProcessed: number;
}

export class FakeOcrService {
  /** Recognizes the text of one box; the real service ignores a repeated reference, this fake does not. */
  public recognizeBox(reference: string, collectionId: string, boxNumber: number, _timeoutMs: number): BoxWorkResult {
    console.log(`OCR ${reference}: collection ${collectionId}, box ${boxNumber}`);
    return { pagesProcessed: 300 };
  }
}

export class FakeColorCorrectionService {
  /** Cleans up the images of one box; the real service ignores a repeated reference, this fake does not. */
  public cleanUpBox(reference: string, collectionId: string, boxNumber: number, _timeoutMs: number): BoxWorkResult {
    console.log(`color correction ${reference}: collection ${collectionId}, box ${boxNumber}`);
    return { pagesProcessed: 300 };
  }
}
