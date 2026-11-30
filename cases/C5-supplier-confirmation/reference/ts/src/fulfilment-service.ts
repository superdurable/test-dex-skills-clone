/** A fake fulfilment service: one hand-off per caller-chosen reference, with a fixed result. */
export class FakeFulfilmentService {
  private readonly handOffsByReference = new Map<string, string>();

  /** Hands a confirmed purchase order to fulfilment once per reference. */
  public handOff(purchaseOrderNumber: string, reference: string): string {
    const existing = this.handOffsByReference.get(reference);
    if (existing !== undefined) {
      return existing;
    }
    const fulfilmentId = `FUL-${purchaseOrderNumber}`;
    this.handOffsByReference.set(reference, fulfilmentId);
    return fulfilmentId;
  }
}
