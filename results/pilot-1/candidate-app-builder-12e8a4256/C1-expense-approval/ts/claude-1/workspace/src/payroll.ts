export interface ReimbursementRequest {
  /** Caller-chosen reference; repeated calls with it are one payment. */
  readonly reference: string;
  readonly employee: string;
  readonly amountUsd: number;
}

export interface PayrollService {
  /** May throw on timeout after having paid, or while payroll is down. */
  reimburse(request: ReimbursementRequest, signal?: AbortSignal): Promise<{ readonly paymentNumber: string }>;
}

/** Stand-in for the external payroll service: fixed result, no network. */
export const fixedPayrollService: PayrollService = {
  async reimburse() {
    return { paymentNumber: "PAYROLL-0001" };
  },
};
