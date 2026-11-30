import type { Claim } from "./claims.js";

export class Payroll {
  private readonly endpoint: URL;

  constructor(baseUrl: string) {
    this.endpoint = new URL(`${baseUrl.replace(/\/+$/, "")}/payroll/payments`);
    if (this.endpoint.protocol !== "http:" && this.endpoint.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  async reimburse(claim: Claim, reference: string, cancellationSignal: AbortSignal): Promise<string> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([cancellationSignal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify({
        reference,
        claim_number: claim.claim_number,
        employee: claim.employee,
        amount_usd: claim.amount_usd,
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Payroll returned HTTP ${response.status}`);
    }
    const result = await response.json();
    if (typeof result?.payment_number !== "string" || !result.payment_number || result.reference !== reference) {
      throw new Error("Invalid payroll payment response");
    }
    return result.payment_number;
  }
}
