// External services are replaced by functions that return fixed results.

export interface PayrollRequest {
  /** Caller-chosen reference; payroll treats repeated calls with it as one payment. */
  readonly reference: string;
  readonly employeeId: string;
  readonly amountUsd: number;
}

export interface PayrollService {
  reimburse(request: PayrollRequest, signal: AbortSignal): Promise<{ readonly paymentNumber: string }>;
}

/** Fixed-result payroll stand-in. The payment number depends only on the reference. */
export const fixedPayrollService: PayrollService = {
  async reimburse(request) {
    return { paymentNumber: `PAY-${request.reference}` };
  },
};
