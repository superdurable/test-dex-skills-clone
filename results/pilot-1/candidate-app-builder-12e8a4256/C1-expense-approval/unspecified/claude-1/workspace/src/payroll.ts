// Stand-in for the external payroll service. The real service accepts a caller-chosen
// reference and treats repeated calls with the same reference as one payment.
export interface PayrollRequest {
  readonly reference: string;
  readonly employee: string;
  readonly amountCents: number;
}
export interface PayrollPayment {
  readonly paymentNumber: string;
}
export type PayrollService = (request: PayrollRequest, signal?: AbortSignal) => Promise<PayrollPayment>;

/** Fixed-result stub: always succeeds and derives the payment number from the reference. */
export const fixedPayrollService: PayrollService = async (request) => ({
  paymentNumber: `PAYROLL-${request.reference}`,
});
