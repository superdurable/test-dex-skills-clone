// Client for the provided payroll service (base URL from DEX_TEST_SERVICES_URL).
export class PayrollUnavailableError extends Error {}

export interface PaymentRequest {
  readonly reference: string;
  readonly claimNumber: string;
  readonly employee: string;
  readonly amountUsd: number;
}

export class PayrollClient {
  public constructor(private readonly baseUrl: string) {}

  /** Idempotent: the same reference is one payment at the service. Throws on any non-200 so the Step retries. */
  public async pay(request: PaymentRequest, signal: AbortSignal): Promise<string> {
    const response = await fetch(`${this.baseUrl}/payroll/payments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference: request.reference,
        claim_number: request.claimNumber,
        employee: request.employee,
        amount_usd: request.amountUsd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    if (response.status !== 200) {
      throw new PayrollUnavailableError(`payroll responded ${response.status}`);
    }
    const body = (await response.json()) as { payment_number?: string };
    if (typeof body.payment_number !== "string") {
      throw new PayrollUnavailableError("payroll response has no payment_number");
    }
    return body.payment_number;
  }
}
