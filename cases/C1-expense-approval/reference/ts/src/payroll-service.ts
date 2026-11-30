/** A fake payroll service: one payment per caller-chosen reference, with a fixed result. */
export class FakePayrollService {
  private readonly paymentsByReference = new Map<string, string>();

  /** Pays a claim once per reference and returns the payment number. */
  public reimburse(claimNumber: string, amountUsd: number, reference: string): string {
    const existing = this.paymentsByReference.get(reference);
    if (existing !== undefined) {
      return existing;
    }
    const paymentNumber = `PAY-${claimNumber}`;
    this.paymentsByReference.set(reference, paymentNumber);
    console.log(`payroll paid ${amountUsd} USD for ${claimNumber} (reference ${reference})`);
    return paymentNumber;
  }
}
