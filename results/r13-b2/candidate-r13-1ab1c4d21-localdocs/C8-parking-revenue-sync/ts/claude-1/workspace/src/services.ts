// Clients for the provided parking-meter and treasury-ledger services.
const base = (): string => {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
};

export class LedgerRejectedError extends Error {}

export async function fetchTakings(agreementId: string, exportNumber: number, signal: AbortSignal): Promise<number> {
  const query = new URLSearchParams({ agreement_id: agreementId, export_number: String(exportNumber) });
  const response = await fetch(`${base()}/meters/takings?${query}`, { signal });
  const body = (await response.json()) as { amount_cents?: number; error?: string };
  if (!response.ok || typeof body.amount_cents !== "number") {
    throw new Error(`takings read failed (${response.status}): ${body.error ?? "no amount"}`);
  }
  return body.amount_cents;
}

// The reference is stable per agreement and export, so repeated calls book once.
export async function bookTakings(
  reference: string, agreementId: string, exportNumber: number, amountCents: number, signal: AbortSignal,
): Promise<string> {
  const response = await fetch(`${base()}/ledger/bookings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reference, agreement_id: agreementId, export_number: exportNumber, amount_cents: amountCents }),
    signal,
  });
  const body = (await response.json()) as { booking_id?: string; error?: string };
  if (!response.ok || !body.booking_id) {
    throw new Error(`ledger booking failed (${response.status}): ${body.error ?? "no booking id"}`);
  }
  return body.booking_id;
}
