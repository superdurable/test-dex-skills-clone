import { Attribute, AttributeMap, Channel, Stream, jsonCodec, stringCodec } from "@superdurable/dex";

export type ModelName = "fast" | "careful";
export type ToolName = "search_flights" | "read_travel_policy" | "book_flight" | "cancel_booking";
export const APPROVAL_TOOLS: readonly string[] = ["book_flight", "cancel_booking"];

export interface ToolCall {
  readonly id: string; // id given by the model (not unique across calls)
  readonly name: string;
  readonly args: string; // JSON text
}

export interface Msg {
  readonly seq: number;
  readonly role: "user" | "assistant" | "tool" | "note";
  readonly content: string | null;
  readonly at: string;
  readonly toolCall?: ToolCall;
  readonly toolCallId?: string;
  readonly kind?: "stopped" | "error";
}

export interface PendingCall {
  /** Stable identity of this tool request; also the booking-service reference. */
  readonly requestId: string;
  readonly toolCall: ToolCall;
  readonly phase: "awaiting_approval" | "running_read" | "admitted";
  readonly decision?: "approved" | "declined";
}

export interface Convo {
  readonly nextSeq: number;
  readonly status: "idle" | "running";
  readonly turnId: string;
  readonly round: number;
  readonly model: ModelName;
  readonly stopRequested: boolean;
  /** true when the Stop RPC scheduled ResolveStopped; false when an admitted call's commit step will. */
  readonly resolveScheduled: boolean;
  readonly pendingCall?: PendingCall;
}

export interface InboxMessage {
  readonly id: string;
  readonly text: string;
  readonly sentAt: string;
}
export interface ApprovalMessage {
  readonly requestId: string;
  readonly approve: boolean;
}
export interface AnswerDelta {
  readonly turnId: string;
  readonly attempt: number;
  readonly delta?: string;
  readonly done?: boolean;
}

const json = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (v) => v as T });

export const INITIAL_CONVO: Convo = {
  nextSeq: 0, status: "idle", turnId: "", round: 0, model: "fast", stopRequested: false, resolveScheduled: false,
};

/** Full history: one instance per message, keyed by zero-padded sequence number. Written once, read page by page. */
export const history = new AttributeMap<Msg>("history", json<Msg>("Msg"));
/** Messages the model may still see verbatim (not yet summarized). Bounded by the compaction threshold. */
export const window = new Attribute<Msg[]>("window", json<Msg[]>("MsgList"));
export const summary = new Attribute<string>("summary", stringCodec);
export const convo = new Attribute<Convo>("convo", json<Convo>("Convo"));
/** The employee's chosen model; copied into `convo.model` when an answer starts. */
export const modelChoice = new Attribute<string>("model-choice", stringCodec);

export const inbox = new Channel<InboxMessage>("inbox", json<InboxMessage>("InboxMessage"));
export const approvals = new Channel<ApprovalMessage>("approvals", json<ApprovalMessage>("ApprovalMessage"));
export const answer = new Stream<AnswerDelta>("answer", json<AnswerDelta>("AnswerDelta"), 4 << 20);

export const seqKey = (seq: number): string => String(seq).padStart(9, "0");
