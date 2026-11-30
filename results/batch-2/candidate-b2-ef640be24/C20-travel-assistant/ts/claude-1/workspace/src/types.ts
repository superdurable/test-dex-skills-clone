// Shared, serialisable types of the travel assistant.

export type ModelChoice = "fast" | "careful";

export type ToolName = "searchFlights" | "readTravelPolicy" | "bookFlight" | "cancelBooking";

/** Tools that spend or credit company money. They need approval of the exact request. */
export const WRITE_TOOLS: readonly ToolName[] = ["bookFlight", "cancelBooking"];

export interface ToolCall {
  readonly id: string; // deterministic: `${turnId}-c${n}`
  readonly name: ToolName;
  readonly args: Readonly<Record<string, string>>;
}

export interface ChatMessage {
  readonly seq: number; // 0-based, dense, never reused
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly text: string;
  readonly turnId?: string;
  readonly toolCall?: ToolCall; // assistant message that requests a tool
  readonly toolCallId?: string; // tool message answering a call
}

export type MessageDraft = Omit<ChatMessage, "seq">;

/** What the model produced in one call. */
export type ModelOutput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tool"; readonly text: string; readonly name: ToolName; readonly args: Record<string, string> };

/**
 * turn.phase says which kind of Step owns the answer right now. `epoch` changes at every
 * ownership change, so a Step that was overtaken (for example by Stop) can tell it is stale.
 */
export type TurnPhase = "idle" | "model" | "readTool" | "approval" | "effect" | "resolving";

export interface PendingApproval {
  readonly approvalId: string; // equals the tool call id
  readonly toolCall: ToolCall; // the exact request the employee approves
  readonly status: "waiting" | "decided" | "executing";
}

export interface TurnState {
  readonly turnId: string; // `t${seq of the user message}`
  readonly model: ModelChoice; // fixed when the answer starts
  readonly phase: TurnPhase;
  readonly epoch: number;
  readonly stopRequested: boolean;
  readonly toolCalls: number;
  readonly openCalls: readonly ToolCall[]; // requested, no result yet
  readonly pendingApproval?: PendingApproval;
}

export interface ConversationMeta {
  readonly nextSeq: number;
  readonly currentStart: number; // first seq in chunk "current"
  readonly summaryPending: boolean; // chunk "toSummarize" waits for compaction
}

export interface Summary {
  readonly text: string;
  readonly throughSeq: number; // covers seq < throughSeq
}

export interface ApprovalDecision {
  readonly approvalId: string;
  readonly approve: boolean;
}

export interface TurnEvent {
  readonly turnId: string;
  readonly kind: "started" | "finished" | "stopped";
}

export interface QueuedMessage {
  readonly messageId: string;
  readonly text: string;
}

export interface AssistantSnapshot {
  readonly modelPreference: ModelChoice;
  readonly turn: TurnState | undefined;
  readonly queued: readonly QueuedMessage[];
  readonly nextSeq: number;
  readonly summaryThroughSeq: number;
  readonly newestPageToken: string; // "current"
}

export interface MessagesPage {
  readonly pageToken: string;
  readonly messages: readonly ChatMessage[]; // ascending seq inside the page
  readonly olderPageToken: string | undefined; // undefined: oldest page reached
}

export type StopResult = "stopped" | "stopping-after-effect" | "not-current";
export type DecisionResult = "accepted" | "no-such-approval";

export const CHUNK_SIZE = 50;
export const MAX_TOOL_CALLS_PER_ANSWER = 8;
export const MAX_MESSAGE_CHARS = 8_000;
