// Stand-in for the external payroll service. Returns a fixed result and never
// calls a real service. The real service treats repeated calls with the same
// reference as one payment, which this stand-in mimics by being a pure function.

export interface PayrollReimbursementRequest {
  /** Caller-chosen reference. Repeating it never pays twice. */
  readonly reference: string;
  readonly employee: string;
  readonly amountUsd: number;
}

export interface PayrollReimbursementResult {
  readonly paymentNumber: string;
}

export interface PayrollService {
  reimburse(request: PayrollReimbursementRequest, signal: AbortSignal): Promise<PayrollReimbursementResult>;
}

export const fixedPayrollService: PayrollService = {
  async reimburse(): Promise<PayrollReimbursementResult> {
    return { paymentNumber: "PAYROLL-0001" };
  },
};
