// Fixed-result stand-in for the real payroll service. It deduplicates by reference
// like the real one, and returns a fixed payment number derived from the reference.
export interface PayrollService {
  reimburse(request: {
    reference: string;
    employee: string;
    amountUsd: number;
  }, signal: AbortSignal): Promise<{ paymentNumber: string }>;
}

export class FakePayrollService implements PayrollService {
  public async reimburse(request: { reference: string }): Promise<{ paymentNumber: string }> {
    return { paymentNumber: `PAY-${request.reference}` };
  }
}
