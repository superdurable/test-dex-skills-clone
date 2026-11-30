import { jsonCodec } from "@superdurable/dex";

export type ModelName = "fast" | "careful";
export const MODEL_NAMES: readonly ModelName[] = ["fast", "careful"];

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string; // JSON text, exactly as the model produced it
}

/** One saved conversation message. `seq` is its permanent position in the whole history. */
export interface Msg {
  readonly seq: number;
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly turnId: string;
  readonly at: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly kind?: "stopped";
}

export interface Meta {
  readonly nextSeq: number;
  /** Summary of every message with seq <= summarizedThrough. */
  readonly summary: string;
  readonly summarizedThrough: number;
}

export interface PendingApproval {
  readonly callId: string;
  readonly tool: "book_flight" | "cancel_booking";
  readonly arguments: Record<string, string>;
  readonly decided: boolean;
}

export type Phase = "model" | "readtool" | "approval" | "mutation" | "idle";

export interface Turn {
  readonly turnId: string;
  readonly employee: string;
  readonly model: ModelName;
  readonly status: "active" | "idle";
  readonly phase: Phase;
  readonly iteration: number;
  readonly stopRequested: boolean;
  readonly pendingApproval?: PendingApproval;
}

export interface Inbound {
  readonly messageId: string;
  readonly text: string;
  readonly sentAt: string;
}

export interface ApprovalDecision {
  readonly callId: string;
  readonly approved: boolean;
}

export interface AnswerDelta {
  readonly turnId: string;
  readonly iteration: number;
  readonly attempt: number;
  readonly delta: string;
}

export interface CallRef {
  readonly turnId: string;
  readonly iteration: number;
}

export interface ModelResult extends CallRef {
  readonly content: string;
  readonly toolName?: string;
  readonly toolArguments?: string;
}

export interface ToolRequest extends CallRef {
  readonly callId: string;
  readonly name: string;
  readonly arguments: string;
  readonly employee: string;
}

export interface ToolOutcome extends CallRef {
  readonly callId: string;
  readonly name: string;
  readonly content: string;
  readonly mutation: boolean;
}

export const passthrough = <T>(typeName: string) =>
  jsonCodec<T>({ typeName, decode: (value) => value as T });

export const READ_TOOLS = ["search_flights", "read_travel_policy"] as const;
export const MUTATING_TOOLS = ["book_flight", "cancel_booking"] as const;

export const TOOL_DEFINITIONS = [
  fn("search_flights", "Search flights", { origin: "string", destination: "string", date: "string" }),
  fn("read_travel_policy", "Read the company travel policy", { topic: "string" }),
  fn("book_flight", "Book a flight (needs employee approval)", { flight_number: "string", date: "string" }),
  fn("cancel_booking", "Cancel a booking (needs employee approval)", { booking_number: "string" }),
];

function fn(name: string, description: string, props: Record<string, string>) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(Object.keys(props).map((k) => [k, { type: "string" }])),
        required: Object.keys(props),
      },
    },
  };
}

export const msgKey = (seq: number): string => String(seq).padStart(12, "0");
