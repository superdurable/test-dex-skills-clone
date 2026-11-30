/** The payroll service. Calls with the same reference are one payment. */
export interface PayrollService {
  pay(request: { reference: string; employee: string; amountUsd: number }, signal: AbortSignal): Promise<{ paymentNumber: string }>;
}

/** Stand-in for the real payroll service: always succeeds with a fixed payment number. */
export const fixedPayrollService: PayrollService = {
  async pay() {
    return { paymentNumber: "PAY-100001" };
  },
};
