import type { Claim } from "./claim.js";

export class Payroll {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL("/payroll/payments", baseUrl);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  async reimburse(claim: Claim, reference: string, cancellation: AbortSignal): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference,
        claim_number: claim.claim_number,
        employee: claim.employee,
        amount_usd: claim.amount_usd,
      }),
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Payroll returned HTTP ${response.status}`);
    }

    const result = await response.json() as Partial<{
      reference: string;
      payment_number: string;
    }> | null;
    if (result?.reference !== reference ||
        typeof result.payment_number !== "string" || !result.payment_number.trim()) {
      throw new Error("Payroll returned an invalid payment confirmation");
    }
    return result.payment_number;
  }
}
