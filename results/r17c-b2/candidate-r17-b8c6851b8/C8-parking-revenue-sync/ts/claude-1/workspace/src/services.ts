import type { ExportServices } from "./flow.js";

export function httpServices(baseUrl: string): ExportServices {
  async function json(res: Response): Promise<any> {
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body;
  }
  return {
    async takings(agreementId, exportNumber, signal) {
      const q = new URLSearchParams({ agreement_id: agreementId, export_number: String(exportNumber) });
      const body = await json(await fetch(`${baseUrl}/meters/takings?${q}`, { signal }));
      return Number(body.amount_cents);
    },
    async book(args, signal) {
      const body = await json(await fetch(`${baseUrl}/ledger/bookings`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal,
        body: JSON.stringify({ reference: args.reference, agreement_id: args.agreementId, export_number: args.exportNumber, amount_cents: args.amountCents }),
      }));
      return String(body.booking_id);
    },
  };
}
