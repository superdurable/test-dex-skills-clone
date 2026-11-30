/** Stand-in for the external vendor translation service. Returns fixed results. */
export interface VendorService {
  /** Submits a document; the idempotency key makes a repeat return the same job. */
  submitDocument(accountNumber: number, idempotencyKey: string, documentText: string, targetLanguage: string): Promise<{ jobId: string }>;
  checkJob(accountNumber: number, jobId: string): Promise<{ done: boolean; translatedText?: string }>;
}

export class FixedVendorService implements VendorService {
  public async submitDocument(accountNumber: number, idempotencyKey: string): Promise<{ jobId: string }> {
    return { jobId: `vendor-${accountNumber}-${idempotencyKey}` };
  }

  public async checkJob(_accountNumber: number, jobId: string): Promise<{ done: boolean; translatedText?: string }> {
    return { done: true, translatedText: `[translated] ${jobId}` };
  }
}
