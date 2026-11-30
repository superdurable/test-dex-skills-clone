import type { Claim } from "./claim.js";

export class Payroll {
  private readonly endpoint: URL;

  public constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP base URL");
    }
    url.pathname = url.pathname.replace(/\/?$/, "/");
    this.endpoint = new URL("payroll/payments", url);
  }

  public async reimburse(claim: Claim, signal: AbortSignal): Promise<string> {
    // Claim numbers are unique across all submissions to this payroll service.
    const reference = `expense-claim:${claim.claim_number}`;
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference,
        claim_number: claim.claim_number,
        employee: claim.employee,
        amount_usd: claim.amount_usd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Payroll payment returned HTTP ${response.status}`);
    }
    const receipt = await response.json() as { reference?: unknown; payment_number?: unknown } | null;
    if (receipt?.reference !== reference || typeof receipt.payment_number !== "string"
      || receipt.payment_number.trim() === "") {
      throw new Error("Payroll returned an invalid payment receipt");
    }
    return receipt.payment_number;
  }
}
