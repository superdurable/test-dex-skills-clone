// Fixed-result stand-ins for every external service. Nothing here touches a network.
import type { ChatMessage, ModelChoice, ModelOutput, ToolName } from "./types.js";

export interface BookingResult {
  readonly status: "booked" | "not-found";
  readonly reference: string;
  readonly confirmation: string;
  readonly chargedCents: number;
}
export interface CancellationResult {
  readonly status: "cancelled" | "not-found";
  readonly reference: string;
  readonly creditedCents: number;
}

/** The booking service accepts a caller-chosen reference and is idempotent on it. */
export interface TravelServices {
  searchFlights(args: Record<string, string>, signal: AbortSignal): Promise<string>;
  readTravelPolicy(signal: AbortSignal): Promise<string>;
  bookFlight(request: { reference: string; flightId: string }, signal: AbortSignal): Promise<BookingResult>;
  cancelBooking(request: { reference: string; bookingReference: string }, signal: AbortSignal): Promise<CancellationResult>;
  /** Read-only lookup of an earlier booking or cancellation by its caller-chosen reference. */
  lookupOperation(reference: string, signal: AbortSignal): Promise<BookingResult | CancellationResult | undefined>;
  /** Streams text deltas through onDelta and returns the whole output. */
  callModel(request: ModelRequest, onDelta: (text: string) => void, signal: AbortSignal): Promise<ModelOutput>;
  summarize(previousSummary: string, messages: readonly ChatMessage[], signal: AbortSignal): Promise<string>;
}

export interface ModelRequest {
  readonly model: ModelChoice;
  readonly summary: string;
  readonly messages: readonly ChatMessage[]; // recent messages only
}

export class ProviderTimeoutError extends Error {}

export interface FixedServicesOptions {
  /** The first booking call per reference books and then times out, like the real service may. */
  readonly timeoutAfterBookingOnce?: boolean;
  /** Pause inside every model call, so a demo can press Stop mid-answer. */
  readonly modelDelayMs?: number;
  /** Pause inside a booking call, so a demo can press Stop while it runs. */
  readonly bookingDelayMs?: number;
}

/** Ledger exposed for tests and the demo: how often money really moved per reference. */
export interface FixedServices extends TravelServices {
  readonly charges: Map<string, number>;
  readonly credits: Map<string, number>;
  readonly bookingCalls: Map<string, number>;
  readonly modelCalls: { model: ModelChoice }[];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createFixedServices(options: FixedServicesOptions = {}): FixedServices {
  const bookings = new Map<string, BookingResult>();
  const cancellations = new Map<string, CancellationResult>();
  const charges = new Map<string, number>();
  const credits = new Map<string, number>();
  const bookingCalls = new Map<string, number>();
  const modelCalls: { model: ModelChoice }[] = [];

  return {
    charges, credits, bookingCalls, modelCalls,
    async searchFlights() {
      return "UA100 SFO->JFK 08:00 $420; DL200 SFO->JFK 11:30 $389; AA300 SFO->JFK 17:15 $455";
    },
    async readTravelPolicy() {
      return "Economy only. Book 14+ days ahead. Max $600 domestic per leg. Cancel at least 24h before departure.";
    },
    async bookFlight({ reference, flightId }) {
      bookingCalls.set(reference, (bookingCalls.get(reference) ?? 0) + 1);
      if (options.bookingDelayMs) await sleep(options.bookingDelayMs, new AbortController().signal);
      let booking = bookings.get(reference);
      const first = booking === undefined;
      if (!booking) {
        booking = { status: "booked", reference, confirmation: `CONF-${flightId}`, chargedCents: 42_000 };
        bookings.set(reference, booking);
        charges.set(reference, (charges.get(reference) ?? 0) + 1); // the card is charged once per reference
      }
      if (first && options.timeoutAfterBookingOnce) throw new ProviderTimeoutError("booking service timed out");
      return booking;
    },
    async cancelBooking({ reference, bookingReference }) {
      let result = cancellations.get(reference);
      if (!result) {
        result = { status: "cancelled", reference: bookingReference, creditedCents: 42_000 };
        cancellations.set(reference, result);
        credits.set(reference, (credits.get(reference) ?? 0) + 1);
      }
      return result;
    },
    async lookupOperation(reference) {
      return bookings.get(reference) ?? cancellations.get(reference);
    },
    async callModel({ model, messages }, onDelta, signal) {
      modelCalls.push({ model });
      const output = scriptedModel(model, messages);
      const words = output.text.split(" ");
      for (const word of words) {
        await sleep(options.modelDelayMs ?? 0, signal);
        onDelta(word + " ");
      }
      return output;
    },
    async summarize(previous, messages) {
      const first = messages[0]?.seq ?? 0;
      const last = messages[messages.length - 1]?.seq ?? 0;
      return `${previous ? previous + " | " : ""}messages ${first}-${last}: ${messages.length} items about trips`;
    },
  };
}

/** Deterministic stand-in for a language model. */
function scriptedModel(model: ModelChoice, messages: readonly ChatMessage[]): ModelOutput {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastUserIndex = lastUser ? messages.indexOf(lastUser) : -1;
  const tail = messages.slice(lastUserIndex + 1);
  const request = (lastUser?.text ?? "").toLowerCase();
  const tag = model === "careful" ? "[careful]" : "[fast]";
  const toolResult = (name: ToolName) =>
    tail.find((m) => m.role === "tool" && m.toolCallId !== undefined && tail.some((a) => a.toolCall?.id === m.toolCallId && a.toolCall?.name === name));
  const wantTool = (name: ToolName, args: Record<string, string>, text: string): ModelOutput => ({ kind: "tool", name, args, text });

  if (request.includes("policy")) {
    const result = toolResult("readTravelPolicy");
    return result
      ? { kind: "text", text: `${tag} Policy: ${result.text}` }
      : wantTool("readTravelPolicy", {}, `${tag} Let me read the travel policy.`);
  }
  if (request.includes("cancel")) {
    const result = toolResult("cancelBooking");
    if (result) return { kind: "text", text: `${tag} ${result.text}` };
    const reference = /\bbk-[\w:-]+/i.exec(lastUser?.text ?? "")?.[0] ?? "unknown";
    return wantTool("cancelBooking", { bookingReference: reference }, `${tag} I will cancel ${reference}.`);
  }
  if (request.includes("book")) {
    const result = toolResult("bookFlight");
    if (result) return { kind: "text", text: `${tag} ${result.text}` };
    const flightId = /\b[A-Z]{2}\d{2,4}\b/.exec(lastUser?.text ?? "")?.[0] ?? "UA100";
    return wantTool("bookFlight", { flightId }, `${tag} I will book ${flightId}.`);
  }
  if (request.includes("flight")) {
    const result = toolResult("searchFlights");
    return result
      ? { kind: "text", text: `${tag} Options: ${result.text}` }
      : wantTool("searchFlights", { from: "SFO", to: "JFK" }, `${tag} Searching flights.`);
  }
  return { kind: "text", text: `${tag} I can search flights, read the policy, book and cancel.` };
}
