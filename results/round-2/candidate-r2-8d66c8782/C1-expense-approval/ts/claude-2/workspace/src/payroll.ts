/** External payroll service boundary. The reference makes repeated calls one payment. */
export interface PayrollRequest {
  readonly reference: string;
  readonly employeeId: string;
  readonly amountUsdCents: number;
  readonly description: string;
}

export interface PayrollService {
  reimburse(request: PayrollRequest, signal: AbortSignal): Promise<{ readonly paymentNumber: string }>;
}

/** Fixed-result stand-in: same reference, same payment number. */
export class FixedPayrollService implements PayrollService {
  public async reimburse(request: PayrollRequest, _signal: AbortSignal): Promise<{ readonly paymentNumber: string }> {
    return { paymentNumber: `PAY-${request.reference}` };
  }
}
