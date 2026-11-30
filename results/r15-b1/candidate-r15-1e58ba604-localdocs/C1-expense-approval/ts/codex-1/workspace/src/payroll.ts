import type { Claim } from "./expense-claim.js";

export class Payroll {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/payroll/payments", baseUrl);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  async pay(claim: Claim, reference: string, cancellation: AbortSignal): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        reference,
        claim_number: claim.claimNumber,
        employee: claim.employee,
        amount_usd: claim.amountUsd,
      }),
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Payroll returned HTTP ${response.status}`);
    }

    const payment = await response.json() as { reference?: unknown; payment_number?: unknown } | null;
    if (payment?.reference !== reference || typeof payment.payment_number !== "string" || !payment.payment_number) {
      throw new Error("Payroll returned an invalid payment confirmation");
    }
    return payment.payment_number;
  }
}
