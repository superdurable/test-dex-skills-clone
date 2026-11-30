// Stand-ins for the external vendor translation service. They return fixed results.

export interface VendorSubmission {
  readonly vendorJobId: string;
}

export type VendorStatus =
  | { readonly state: "running" }
  | { readonly state: "done"; readonly translatedDocumentRef: string }
  | { readonly state: "failed"; readonly reason: string };

/** Idempotent per idempotencyKey: submitting the same key twice returns the same vendor job. */
export async function submitToVendor(
  accountFlowId: string,
  idempotencyKey: string,
  documentRef: string,
  targetLanguage: string,
): Promise<VendorSubmission> {
  void accountFlowId; void documentRef; void targetLanguage;
  return { vendorJobId: `vendor-job:${idempotencyKey}` };
}

export async function getVendorStatus(accountFlowId: string, vendorJobId: string): Promise<VendorStatus> {
  void accountFlowId;
  return { state: "done", translatedDocumentRef: `translated/${vendorJobId}` };
}

/** Pause between two vendor polls inside one long Execute. */
export const VENDOR_POLL_INTERVAL_MS = 30_000;
