/** Payroll service port. The real service accepts a caller-chosen reference and treats repeats as one payment. */
export interface PayrollService {
  reimburse(request: {
    readonly reference: string;
    readonly employee: string;
    readonly amountUsd: number;
  }, signal?: AbortSignal): Promise<{ readonly paymentNumber: string }>;
}

/** Stand-in that returns a fixed result for a reference. No real call is made. */
export const fakePayrollService: PayrollService = {
  async reimburse({ reference }) {
    return { paymentNumber: `PAY-${reference}` };
  },
};
