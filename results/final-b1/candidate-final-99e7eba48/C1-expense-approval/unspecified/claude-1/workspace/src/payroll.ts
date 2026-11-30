// Stand-in for the external payroll service. It returns fixed results and makes no network call.
// The real service accepts a caller-chosen reference and treats repeated calls with the same
// reference as one payment, which is the behavior this stand-in mimics.

export interface ReimbursementRequest {
  /** Caller-chosen idempotency reference; the same reference never pays twice. */
  readonly reference: string;
  readonly employee: string;
  readonly amountCents: number;
}

export interface ReimbursementReceipt {
  readonly paymentNumber: string;
}

export interface PayrollService {
  reimburse(request: ReimbursementRequest, signal?: AbortSignal): Promise<ReimbursementReceipt>;
}

export const fixedPayrollService: PayrollService = {
  async reimburse(request) {
    return { paymentNumber: `PAY-${request.reference}` };
  },
};
