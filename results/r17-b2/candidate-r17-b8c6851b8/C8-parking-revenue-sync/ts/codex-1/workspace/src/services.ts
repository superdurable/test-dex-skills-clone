import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

const SECOND = 1_000;
export const HOUR = 60 * 60 * SECOND;
export const METER_TIMEOUT = 10 * SECOND;
export const LEDGER_TIMEOUT = 2 * HOUR + 10 * SECOND;

export class ParkingServices {
  private readonly baseUrl?: URL;

  constructor(baseUrl?: string) {
    if (baseUrl !== undefined) {
      const url = new URL(baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
      }
      this.baseUrl = url;
    }
  }

  async getTakings(agreementId: string, exportNumber: number, signal: AbortSignal): Promise<number> {
    const query = new URLSearchParams({ agreement_id: agreementId, export_number: String(exportNumber) });
    const data = await this.call(`/meters/takings?${query}`, signal, METER_TIMEOUT);
    const amount = data.amount_cents;
    if (typeof amount !== "number" || !Number.isSafeInteger(amount)) {
      throw new Error("Meter response did not contain an integer amount_cents");
    }
    return amount;
  }

  async book(agreementId: string, exportNumber: number, amountCents: number, signal: AbortSignal): Promise<string> {
    const reference = `parking:${encodeURIComponent(agreementId)}:${exportNumber}`;
    const data = await this.call("/ledger/bookings", signal, LEDGER_TIMEOUT, {
      reference,
      agreement_id: agreementId,
      export_number: exportNumber,
      amount_cents: amountCents,
    });
    if (data.reference !== reference || typeof data.booking_id !== "string" || !data.booking_id) {
      throw new Error("Ledger response did not identify the booking for this reference");
    }
    return data.booking_id;
  }

  private async call(
    path: string,
    signal: AbortSignal,
    timeoutMs: number,
    payload?: object,
  ): Promise<Record<string, unknown>> {
    if (!this.baseUrl) {
      throw new Error("Set DEX_TEST_SERVICES_URL to the parking services base URL");
    }
    const url = new URL(path, this.baseUrl);
    const sendRequest = url.protocol === "https:" ? httpsRequest : httpRequest;
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const request = sendRequest(url, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? { accept: "application/json" } : {
          accept: "application/json",
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      }, resolve);
      request.once("error", reject);
      request.end(body);
    });

    response.setEncoding("utf8");
    let raw = "";
    for await (const chunk of response) {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        throw new Error(`${url.pathname} returned an oversized response`);
      }
    }

    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (cause) {
      throw new Error(`${url.pathname} returned HTTP ${response.statusCode} with invalid JSON`, { cause });
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new Error(`${url.pathname} returned an invalid JSON object`);
    }
    const result = data as Record<string, unknown>;
    if (response.statusCode !== 200) {
      const detail = typeof result.error === "string" ? `: ${result.error.slice(0, 1_000)}` : "";
      throw new Error(`${url.pathname} returned HTTP ${response.statusCode}${detail}`);
    }
    return result;
  }
}
