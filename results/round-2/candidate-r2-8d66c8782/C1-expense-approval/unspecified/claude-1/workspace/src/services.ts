// Stand-in for the external payroll service. Returns fixed results; no network.
// The real service accepts a caller-chosen reference and treats repeated calls
// with the same reference as one payment, so a retry after a timeout is safe.
export interface PayrollRequest {
  readonly reference: string;
  readonly employee: string;
  readonly amountCents: number;
}

export interface PayrollService {
  pay(request: PayrollRequest, signal: AbortSignal): Promise<{ paymentNumber: string }>;
}

export class FixedPayrollService implements PayrollService {
  public async pay(request: PayrollRequest, _signal: AbortSignal): Promise<{ paymentNumber: string }> {
    return { paymentNumber: `PAY-${request.reference}` };
  }
}
