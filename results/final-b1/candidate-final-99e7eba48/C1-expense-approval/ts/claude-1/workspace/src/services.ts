// Stand-ins for external services. They return fixed results and call nothing real.

export interface PayrollPaymentRequest {
  /** Caller-chosen reference. Payroll treats repeated calls with the same reference as one payment. */
  readonly reference: string;
  readonly employee: string;
  readonly amountUsd: number;
}

export interface PayrollPaymentResult {
  readonly paymentNumber: string;
}

export interface PayrollService {
  pay(request: PayrollPaymentRequest, signal: AbortSignal): Promise<PayrollPaymentResult>;
}

/** Fixed-result payroll stub. The real service can time out after paying and can be down for hours. */
export class FixedPayrollService implements PayrollService {
  public async pay(request: PayrollPaymentRequest, _signal: AbortSignal): Promise<PayrollPaymentResult> {
    return { paymentNumber: `PAY-${request.reference}` };
  }
}
