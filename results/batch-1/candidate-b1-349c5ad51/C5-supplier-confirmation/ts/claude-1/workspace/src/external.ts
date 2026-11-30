// Stand-ins for external services: fixed results, no network.
export interface FulfilmentReceipt {
  readonly accepted: boolean;
  readonly reference: string;
}

/** Fulfilment service. The idempotency key is stable across retries. */
export async function handOffToFulfilment(
  purchaseOrderId: string,
  idempotencyKey: string,
  _signal: AbortSignal,
): Promise<FulfilmentReceipt> {
  return { accepted: true, reference: `fulfilment-${purchaseOrderId}-${idempotencyKey.length}` };
}
