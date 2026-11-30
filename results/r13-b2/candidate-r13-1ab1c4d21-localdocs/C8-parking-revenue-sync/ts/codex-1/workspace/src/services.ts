type BookingResult =
  | { kind: "booked"; bookingId: string }
  | { kind: "rejected"; reason: string };

export class ParkingServices {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    const url = new URL(this.baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP URL");
    }
  }

  async getTakings(agreementId: string, exportNumber: number, signal: AbortSignal): Promise<number> {
    const query = new URLSearchParams({ agreement_id: agreementId, export_number: String(exportNumber) });
    const { status, body } = await this.requestJson(`/meters/takings?${query}`, signal);
    if (status !== 200) throw new Error(`Meter read failed: ${serviceError(status, body)}`);
    if (
      body?.agreement_id !== agreementId ||
      String(body?.export_number) !== String(exportNumber) ||
      typeof body?.amount_cents !== "number" ||
      !Number.isSafeInteger(body?.amount_cents)
    ) {
      throw new Error("Meter service returned an invalid takings response");
    }
    return body.amount_cents;
  }

  async bookTakings(
    agreementId: string,
    exportNumber: number,
    amountCents: number,
    signal: AbortSignal,
  ): Promise<BookingResult> {
    // This key identifies the same business export across Dex retries and manual recovery.
    const reference = `parking-takings:${agreementId}:${exportNumber}`;
    const { status, body } = await this.requestJson("/ledger/bookings", signal, {
      reference,
      agreement_id: agreementId,
      export_number: exportNumber,
      amount_cents: amountCents,
    });
    if (status === 422) return { kind: "rejected", reason: serviceError(status, body) };
    if (status !== 200) throw new Error(`Ledger call failed: ${serviceError(status, body)}`);
    if (typeof body?.booking_id !== "string" || body.booking_id.length === 0 || body.reference !== reference) {
      throw new Error("Ledger returned an invalid booking confirmation");
    }
    return { kind: "booked", bookingId: body.booking_id };
  }

  private async requestJson(path: string, signal: AbortSignal, payload?: object) {
    const url = new URL(this.baseUrl + path);
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    const data = payload === undefined ? undefined : JSON.stringify(payload);
    // Use the Dex cancellation signal to bound the call. The ledger can take
    // two hours even to return headers.
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = transport(url, {
        agent: false,
        method: data === undefined ? "GET" : "POST",
        headers: data === undefined ? undefined : {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
        signal,
      }, resolve);
      request.on("error", reject);
      request.end(data);
    });
    let raw = "";
    response.setEncoding("utf8");
    for await (const chunk of response) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown> | null;
    return { status: response.statusCode ?? 0, body };
  }
}

function serviceError(status: number, body: unknown): string {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return body.error.slice(0, 1000);
  }
  return `HTTP ${status}`;
}
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

