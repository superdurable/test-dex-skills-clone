import type { Claim } from "./claim.js";

export class Payroll {
  private readonly paymentUrl: URL;

  constructor(baseUrl: string) {
    this.paymentUrl = new URL(`${baseUrl.replace(/\/+$/, "")}/payroll/payments`);
    if (this.paymentUrl.protocol !== "http:" && this.paymentUrl.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL.");
    }
  }

  async pay(claim: Claim, reference: string, signal: AbortSignal): Promise<string> {
    const response = await fetch(this.paymentUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        reference,
        claim_number: claim.claim_number,
        employee: claim.employee,
        amount_usd: claim.amount_usd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      redirect: "error",
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(`Payroll returned HTTP ${response.status} for ${reference}.`);
    }
    const receipt = await response.json() as { payment_number?: unknown; reference?: unknown } | null;
    if (!receipt || receipt.reference !== reference
        || typeof receipt.payment_number !== "string" || !receipt.payment_number.trim()) {
      throw new Error(`Payroll returned an invalid receipt for ${reference}.`);
    }
    return receipt.payment_number;
  }
}
