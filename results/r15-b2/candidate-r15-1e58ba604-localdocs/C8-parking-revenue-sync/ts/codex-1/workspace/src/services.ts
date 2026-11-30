import { request } from "undici";

const HOUR_MS = 60 * 60_000;
const LEDGER_REQUEST_TIMEOUT_MS = 2 * HOUR_MS + 10_000;

export type LedgerResult =
  | { kind: "booked"; bookingId: string }
  | { kind: "rejected"; reason: string };

export function bookingReference(agreementId: string, exportNumber: number): string {
  return `parking-takings:${agreementId}:${exportNumber}`;
}

function jsonObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function errorDetail(body: Record<string, unknown>, status: number): string {
  return typeof body.error === "string" && body.error ? body.error : `HTTP ${status}`;
}

export class ParkingServices {
  constructor(private readonly baseUrl: string) {}

  async takings(agreementId: string, exportNumber: number, cancellation: AbortSignal): Promise<number> {
    const url = new URL(this.baseUrl + "/meters/takings");
    url.searchParams.set("agreement_id", agreementId);
    url.searchParams.set("export_number", String(exportNumber));
    const { statusCode, body } = await request(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(10_000)]),
    });
    const result = jsonObject(await body.json());
    if (statusCode !== 200) {
      throw new Error(`Meter takings failed: ${errorDetail(result, statusCode)}`);
    }
    const amount = result.amount_cents;
    if (
      typeof amount !== "number" || !Number.isSafeInteger(amount) ||
      result.agreement_id !== agreementId || String(result.export_number) !== String(exportNumber)
    ) {
      throw new Error("Meter takings response has invalid export identity or amount");
    }
    return amount;
  }

  async book(
    agreementId: string,
    exportNumber: number,
    amountCents: number,
    cancellation: AbortSignal,
  ): Promise<LedgerResult> {
    const reference = bookingReference(agreementId, exportNumber);
    const { statusCode, body } = await request(this.baseUrl + "/ledger/bookings", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        reference,
        agreement_id: agreementId,
        export_number: exportNumber,
        amount_cents: amountCents,
      }),
      signal: AbortSignal.any([cancellation, AbortSignal.timeout(LEDGER_REQUEST_TIMEOUT_MS)]),
      headersTimeout: LEDGER_REQUEST_TIMEOUT_MS,
      bodyTimeout: LEDGER_REQUEST_TIMEOUT_MS,
    });
    if (statusCode === 422) {
      // The status itself is the ledger's documented definitive rejection.
      const result = jsonObject(await body.json().catch(() => undefined));
      return { kind: "rejected", reason: errorDetail(result, statusCode) };
    }
    const result = jsonObject(await body.json());
    if (statusCode !== 200) {
      throw new Error(`Ledger booking outcome unknown: ${errorDetail(result, statusCode)}`);
    }
    if (typeof result.booking_id !== "string" || !result.booking_id || result.reference !== reference) {
      throw new Error("Ledger booking response has invalid reference or booking ID");
    }
    return { kind: "booked", bookingId: result.booking_id };
  }
}
