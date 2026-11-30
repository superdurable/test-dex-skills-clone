/** The document a customer submits, and the one place that picks its vendor account. */

import { jsonCodec, type Codec } from "@superdurable/dex";

export interface TranslationDocument {
  /** The submission number the customer got; it is also the submission Flow ID. */
  readonly submissionNumber: string;
  readonly customerId: string;
  readonly documentName: string;
  readonly targetLanguage: string;
}

export interface TranslatedDocument {
  readonly submissionNumber: string;
  readonly vendorJobId: string;
}

export interface VendorAccountLoad {
  readonly waitingDocuments: number;
  readonly translationsInProgress: number;
  readonly intakeClosed: boolean;
}

export const translationDocumentCodec: Codec<TranslationDocument> = jsonCodec<TranslationDocument>({
  typeName: "TranslationDocument",
});

export const translatedDocumentCodec: Codec<TranslatedDocument> = jsonCodec<TranslatedDocument>({
  typeName: "TranslatedDocument",
});

export const vendorAccountLoadCodec: Codec<VendorAccountLoad> = jsonCodec<VendorAccountLoad>({
  typeName: "VendorAccountLoad",
});

/** The fixed, ordered account set. Changing its size or order remaps customers. */
export const VENDOR_ACCOUNT_FLOW_IDS: readonly string[] = [
  "vendor-account-0",
  "vendor-account-1",
  "vendor-account-2",
  "vendor-account-3",
];

/** Picks the account by a stable FNV-1a hash of the customer ID, so glossaries stay with one account. */
export function chooseVendorAccountFlowId(customerId: string): string {
  let hash = 2_166_136_261;
  for (const byte of new TextEncoder().encode(customerId)) {
    hash ^= byte;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return VENDOR_ACCOUNT_FLOW_IDS[hash % VENDOR_ACCOUNT_FLOW_IDS.length]!;
}
