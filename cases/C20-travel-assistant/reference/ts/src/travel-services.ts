/** The language model and travel services, replaced by fakes that return fixed results. */

export const MODEL_CHOICE_FAST = "fast";
export const MODEL_CHOICE_CAREFUL = "careful";
const SUMMARY_MAX_CHARACTERS = 4_000;
export type ModelChoice = typeof MODEL_CHOICE_FAST | typeof MODEL_CHOICE_CAREFUL;

export const TOOL_SEARCH_FLIGHTS = "search_flights";
export const TOOL_READ_TRAVEL_POLICY = "read_travel_policy";
export const TOOL_BOOK_FLIGHT = "book_flight";
export const TOOL_CANCEL_BOOKING = "cancel_booking";

/** A read-only tool runs without approval and may retry. */
export function isReadOnlyTool(toolName: string): boolean {
  return toolName === TOOL_SEARCH_FLIGHTS || toolName === TOOL_READ_TRAVEL_POLICY;
}

/** A card tool charges or credits the company card. */
export function isCardTool(toolName: string): boolean {
  return toolName === TOOL_BOOK_FLIGHT || toolName === TOOL_CANCEL_BOOKING;
}

export interface ModelMessage {
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly toolName?: string;
}

export interface RequestedToolCall {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, string>>;
}

export interface TravelModelRequest {
  readonly modelChoice: string;
  readonly summary: string;
  readonly recentMessages: readonly ModelMessage[];
}

export interface TravelModelReply {
  readonly text: string;
  readonly toolCalls: readonly RequestedToolCall[];
}

/** One event of a streamed model answer: a text delta, then the full reply last. */
export type TravelModelEvent =
  | { readonly kind: "delta"; readonly text: string }
  | { readonly kind: "reply"; readonly reply: TravelModelReply };

export interface TravelLanguageModel {
  /** Streams text deltas and ends with the full reply. */
  streamTravelAnswer(request: TravelModelRequest, signal: AbortSignal): AsyncIterable<TravelModelEvent>;
  /** Folds older messages into the running summary. */
  summarizeConversation(previousSummary: string, messages: readonly ModelMessage[]): Promise<string>;
}

export interface TravelServices {
  searchFlights(args: Readonly<Record<string, string>>): Promise<string>;
  readTravelPolicy(args: Readonly<Record<string, string>>): Promise<string>;
  /** Charges the company card; the caller-chosen reference deduplicates retries. */
  bookFlight(args: Readonly<Record<string, string>>, reference: string): Promise<string>;
  /** Credits the company card; the caller-chosen reference deduplicates retries. */
  cancelBooking(args: Readonly<Record<string, string>>, reference: string): Promise<string>;
}

/** Searches first, then proposes a booking, then confirms. */
export class FakeTravelLanguageModel implements TravelLanguageModel {
  public async *streamTravelAnswer(request: TravelModelRequest, signal: AbortSignal): AsyncIterable<TravelModelEvent> {
    const reply = fakeTravelReply(request);
    for (const word of reply.text.split(/(?<= )/)) {
      signal.throwIfAborted();
      yield { kind: "delta", text: word };
    }
    yield { kind: "reply", reply };
  }

  public async summarizeConversation(previousSummary: string, messages: readonly ModelMessage[]): Promise<string> {
    // A real summarizer rewrites the summary within a size budget; this fake keeps the newest part.
    const summary = `${previousSummary} [${messages.length} earlier messages about trips and bookings]`;
    return summary.slice(-SUMMARY_MAX_CHARACTERS);
  }
}

function fakeTravelReply(request: TravelModelRequest): TravelModelReply {
  const last = request.recentMessages.at(-1);
  if (last === undefined) {
    return { text: "How can I help with your trip?", toolCalls: [] };
  }
  if (last.role === "user") {
    return {
      text: "Let me check the policy and search flights.",
      toolCalls: [
        { toolName: TOOL_READ_TRAVEL_POLICY, arguments: { topic: "flights" } },
        { toolName: TOOL_SEARCH_FLIGHTS, arguments: { from: "SFO", to: "JFK" } },
      ],
    };
  }
  if (last.role === "tool" && last.toolName === TOOL_SEARCH_FLIGHTS) {
    return {
      text: "Flight DX100 fits the policy. I need your approval to book it.",
      toolCalls: [{ toolName: TOOL_BOOK_FLIGHT, arguments: { flight: "DX100" } }],
    };
  }
  return { text: `Done (${request.modelChoice} model): ${last.text}`, toolCalls: [] };
}

/** Fixed results; booking and cancelling echo the caller's reference. */
export class FakeTravelServices implements TravelServices {
  public async searchFlights(): Promise<string> {
    return "DX100 SFO-JFK 09:00 $420; DX200 SFO-JFK 13:00 $510";
  }

  public async readTravelPolicy(): Promise<string> {
    return "Economy class only; flights under $600 need no manager sign-off.";
  }

  public async bookFlight(args: Readonly<Record<string, string>>, reference: string): Promise<string> {
    return `Booked ${args.flight}, booking reference ${reference}, charged $420.`;
  }

  public async cancelBooking(args: Readonly<Record<string, string>>, reference: string): Promise<string> {
    return `Cancelled booking ${args.booking}, credit reference ${reference}.`;
  }
}
