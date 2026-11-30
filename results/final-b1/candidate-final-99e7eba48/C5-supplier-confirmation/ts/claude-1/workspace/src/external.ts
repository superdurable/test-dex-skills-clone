// Stand-ins for external services: fixed results, no real calls.
export interface FulfilmentReceipt {
  readonly fulfilmentId: string;
}

/** Fulfilment service stub. The idempotency key lets a real service dedupe retries. */
export async function handOffToFulfilment(
  poId: string,
  supplierNote: string,
  idempotencyKey: string,
): Promise<FulfilmentReceipt> {
  void supplierNote;
  void idempotencyKey;
  return { fulfilmentId: `FUL-${poId}` };
}
