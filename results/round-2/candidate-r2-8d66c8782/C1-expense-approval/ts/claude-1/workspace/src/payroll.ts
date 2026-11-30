// Stand-in for the external payroll service: returns a fixed result.
// The real service accepts a caller-chosen reference and treats repeated calls
// with the same reference as one payment. It may time out after having paid and
// may be down for hours, so callers must retry with the SAME reference.

export interface PayrollPaymentRequest {
  readonly reference: string;
  readonly employee: string;
  readonly amountUsd: number;
}

export interface PayrollPayment {
  readonly paymentNumber: string;
}

export interface PayrollClient {
  pay(request: PayrollPaymentRequest, signal?: AbortSignal): Promise<PayrollPayment>;
}

export const fixedPayrollService: PayrollClient = {
  pay: async () => ({ paymentNumber: "PAY-0001" }),
};
