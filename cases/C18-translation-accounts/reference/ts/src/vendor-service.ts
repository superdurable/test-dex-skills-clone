/** A fake translation vendor that returns a fixed result. */

import type { TranslationDocument } from "./translation-document.js";

/** Submits one translation; the vendor deduplicates by the idempotency key. */
export async function translateWithVendor(
  document: TranslationDocument,
  idempotencyKey: string,
): Promise<{ readonly vendorJobId: string }> {
  return { vendorJobId: `vendor-job-${idempotencyKey}-${document.targetLanguage}` };
}
