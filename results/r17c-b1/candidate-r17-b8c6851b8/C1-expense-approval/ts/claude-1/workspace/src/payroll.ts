export interface PaymentRequest {
  readonly reference: string;
  readonly claimNumber: string;
  readonly employee: string;
  readonly amountUsd: number;
}

/** Calls the provided payroll service. Any non-200 answer or network failure throws, so Dex retries. */
export class PayrollClient {
  public constructor(private readonly baseUrl: string) {}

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
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`payroll responded ${response.status}: ${text}`);
    }
    const body = JSON.parse(text) as { payment_number?: unknown };
    if (typeof body.payment_number !== "string" || body.payment_number === "") {
      throw new Error(`payroll response without payment_number: ${text}`);
    }
    return body.payment_number;
  }
}
