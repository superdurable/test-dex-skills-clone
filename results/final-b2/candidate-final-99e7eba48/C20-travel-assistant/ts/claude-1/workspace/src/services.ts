// External services are replaced by functions with fixed results.
import type { ChatMessage, ModelChoice, ToolCall, ToolName } from "./types.js";

export interface ModelRequest {
  readonly model: ModelChoice;
  readonly summary: string;
  readonly messages: readonly ChatMessage[]; // recent, unsummarized messages
  readonly signal: AbortSignal;
  readonly onDelta: (text: string) => void;
}
export interface ModelResponse {
  readonly text: string;
  readonly toolCalls: readonly { name: ToolName; args: Record<string, unknown> }[];
}
export interface FlightRequest {
  readonly from: string;
  readonly to: string;
  readonly date: string;
  readonly flightNumber: string;
}
export interface BookingResult {
  readonly bookingId: string;
  readonly reference: string;
  readonly chargedCents: number;
}
export interface CancellationResult {
  readonly bookingId: string;
  readonly reference: string;
  readonly creditedCents: number;
}

export interface TravelServices {
  complete(request: ModelRequest): Promise<ModelResponse>;
  summarize(previousSummary: string, messages: readonly ChatMessage[]): Promise<string>;
  searchFlights(query: { from: string; to: string; date: string }, signal: AbortSignal): Promise<readonly object[]>;
  readTravelPolicy(topic: string, signal: AbortSignal): Promise<string>;
  /** Charges the company card. Idempotent per caller-chosen reference. May time out after booking. */
  bookFlight(request: FlightRequest, reference: string, signal: AbortSignal): Promise<BookingResult>;
  /** Credits the company card. Idempotent per caller-chosen reference. */
  cancelBooking(bookingId: string, reference: string, signal: AbortSignal): Promise<CancellationResult>;
}

/** Deterministic fake. `bookTimeoutsAfterBooking` makes the first N calls per reference throw after booking. */
export class FakeTravelServices implements TravelServices {
  public readonly bookCalls: string[] = []; // every call, to count duplicates
  public readonly bookings = new Map<string, BookingResult>();
  public readonly cancellations = new Map<string, CancellationResult>();
  public readonly cancelCalls: string[] = [];
  private readonly timeoutBudget = new Map<string, number>();

  public constructor(public readonly options: { bookTimeoutsAfterBooking?: number; modelDelayMs?: number } = {}) {}

  public async complete(request: ModelRequest): Promise<ModelResponse> {
    const delay = this.options.modelDelayMs ?? 0;
    const last = request.messages[request.messages.length - 1];
    let response: ModelResponse;
    if (last?.role === "tool") {
      response = { text: `Done. Result: ${last.text}`, toolCalls: [] };
    } else {
      const text = (last?.text ?? "").toLowerCase();
      if (text.includes("book")) {
        response = {
          text: "I will book flight LH100 from FRA to JFK.",
          toolCalls: [{ name: "bookFlight", args: { from: "FRA", to: "JFK", date: "2027-03-01", flightNumber: "LH100" } }],
        };
      } else if (text.includes("cancel")) {
        response = {
          text: "I will cancel your booking.",
          toolCalls: [{ name: "cancelBooking", args: { bookingId: "BK-LH100" } }],
        };
      } else if (text.includes("policy")) {
        response = { text: "Let me check the policy.", toolCalls: [{ name: "readTravelPolicy", args: { topic: "airfare" } }] };
      } else if (text.includes("search") || text.includes("flight")) {
        response = {
          text: "Searching flights.",
          toolCalls: [{ name: "searchFlights", args: { from: "FRA", to: "JFK", date: "2027-03-01" } }],
        };
      } else {
        response = { text: `Hello! (${request.model} model) Summary so far: ${request.summary || "none"}.`, toolCalls: [] };
      }
    }
    const words = response.text.split(" ");
    for (const word of words) {
      if (request.signal.aborted) throw request.signal.reason ?? new Error("aborted");
      request.onDelta(word + " ");
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return response;
  }

  public async summarize(previousSummary: string, messages: readonly ChatMessage[]): Promise<string> {
    return `${previousSummary}${previousSummary ? " | " : ""}${messages.length} messages up to #${messages[messages.length - 1]?.seq ?? -1}`;
  }
  public async searchFlights() {
    return [
      { flightNumber: "LH100", priceCents: 54_000 },
      { flightNumber: "UA901", priceCents: 61_000 },
    ];
  }
  public async readTravelPolicy(): Promise<string> {
    return "Economy for flights under 6 hours; book 14 days ahead; max 900 EUR per leg.";
  }
  public async bookFlight(request: FlightRequest, reference: string): Promise<BookingResult> {
    this.bookCalls.push(reference);
    let booking = this.bookings.get(reference);
    if (!booking) {
      booking = { bookingId: `BK-${request.flightNumber}`, reference, chargedCents: 54_000 };
      this.bookings.set(reference, booking);
    }
    const left = this.timeoutBudget.get(reference) ?? this.options.bookTimeoutsAfterBooking ?? 0;
    if (left > 0) {
      this.timeoutBudget.set(reference, left - 1);
      throw new Error("booking service timed out");
    }
    this.timeoutBudget.set(reference, 0);
    return booking;
  }
  public async cancelBooking(bookingId: string, reference: string): Promise<CancellationResult> {
    this.cancelCalls.push(reference);
    let result = this.cancellations.get(reference);
    if (!result) {
      result = { bookingId, reference, creditedCents: 54_000 };
      this.cancellations.set(reference, result);
    }
    return result;
  }
}

export function isReadOnly(call: ToolCall): boolean {
  return call.name === "searchFlights" || call.name === "readTravelPolicy";
}
