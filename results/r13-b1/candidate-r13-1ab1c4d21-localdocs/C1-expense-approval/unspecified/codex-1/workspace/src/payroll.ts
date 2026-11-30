import type { Claim } from "./claim.js";

export class Payroll {
  private readonly endpoint: URL;

  public constructor(baseUrl: string) {
    this.endpoint = new URL(`${baseUrl.replace(/\/+$/, "")}/payroll/payments`);
    if (!["http:", "https:"].includes(this.endpoint.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
  }

  public async pay(claim: Claim, signal: AbortSignal): Promise<string> {
    const reference = `expense-claim:${claim.claim_number}`;
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({
        reference,
        claim_number: claim.claim_number,
        employee: claim.employee,
        amount_usd: claim.amount_usd,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Payroll returned HTTP ${response.status}`);
    }
    const result = await response.json() as { reference?: unknown; payment_number?: unknown } | null;
    if (result?.reference !== reference ||
        typeof result.payment_number !== "string" ||
        result.payment_number.trim() === "") {
      throw new Error("Payroll returned an invalid payment receipt");
    }
    return result.payment_number;
  }
}
