// Shared domain types, chunk layout, and codecs for the travel assistant.

export type ModelChoice = "fast" | "careful";
export type ToolName = "searchFlights" | "readTravelPolicy" | "bookFlight" | "cancelBooking";
export const READ_ONLY_TOOLS: readonly ToolName[] = ["searchFlights", "readTravelPolicy"];
export const MAX_TOOL_CALLS_PER_ANSWER = 4;

export interface ToolCall {
  readonly id: string; // stable: `${turnId}-r${round}-c${index}`
  readonly name: ToolName;
  readonly args: Record<string, unknown>;
}

export type Role = "user" | "assistant" | "tool" | "note";

export interface ChatMessage {
  readonly seq: number;
  readonly role: Role;
  readonly text: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly messageId?: string; // employee-chosen id of a user message
  readonly model?: ModelChoice; // model that wrote an assistant message
}

/** One immutable-once-full page of history; the instance key is derived from the sequence. */
export interface Chunk {
  readonly messages: readonly ChatMessage[];
}

export interface TurnState {
  readonly turnId: string;
  readonly model: ModelChoice; // copied from the preference when the answer started
  readonly status: "answering" | "idle";
  readonly round: number;
  readonly needsModel: boolean;
  readonly pendingCalls: readonly ToolCall[]; // tool calls without a recorded result
  readonly executingCallId?: string; // approved call whose effect has started
  readonly stopRequested: boolean;
}

export interface Approval {
  readonly approvalId: string; // equals the tool call id
  readonly turnId: string;
  readonly call: ToolCall; // the exact request the employee approves
  readonly description: string;
}

export interface Session {
  readonly nextSeq: number;
  readonly summary: string;
  readonly summarizedThrough: number; // messages with seq < this are covered by `summary`
  readonly recentMessageIds: readonly string[]; // bounded; drops duplicate sends
  readonly turnCounter: number;
  readonly turn: TurnState | null;
  readonly approval: Approval | null;
}

export const EMPTY_SESSION: Session = {
  nextSeq: 0,
  summary: "",
  summarizedThrough: 0,
  recentMessageIds: [],
  turnCounter: 0,
  turn: null,
  approval: null,
};

export interface UserMessageInput {
  readonly messageId: string;
  readonly text: string;
}
export interface ApprovalDecision {
  readonly approvalId: string;
  readonly approve: boolean;
}

// ---- layout constants -------------------------------------------------------
export const CHUNK_SIZE = 100;
/** Most messages one Step appends; bounds how many chunk instances it must load. */
export const MAX_APPEND = 6;
/** Summarize when this many messages are not yet covered by the summary. */
export const COMPACT_AT = 60;
/** Messages kept verbatim (not summarized) after compaction. */
export const KEEP_RECENT = 20;
export const RECENT_ID_LIMIT = 200;

export function chunkKey(seq: number): string {
  return String(Math.floor(seq / CHUNK_SIZE) * CHUNK_SIZE).padStart(12, "0");
}
export function chunkKeysForRange(fromSeq: number, toSeqExclusive: number): string[] {
  const keys: string[] = [];
  for (let s = Math.floor(fromSeq / CHUNK_SIZE) * CHUNK_SIZE; s < toSeqExclusive; s += CHUNK_SIZE) {
    keys.push(chunkKey(s));
  }
  return keys;
}
/** Chunks one append of up to MAX_APPEND messages can touch. */
export function appendKeys(nextSeq: number): string[] {
  return chunkKeysForRange(nextSeq, nextSeq + MAX_APPEND);
}
/** Chunks the model context (unsummarized messages) lives in. */
export function contextKeys(session: Session): string[] {
  return chunkKeysForRange(session.summarizedThrough, session.nextSeq);
}
export function olderChunkKey(key: string): string | undefined {
  const start = Number(key);
  return start <= 0 ? undefined : chunkKey(start - CHUNK_SIZE);
}

// ---- events (best-effort Stream; durable truth is in the Attributes) ---------
export type TurnEvent =
  | { type: "turn-started"; turnId: string; model: ModelChoice }
  | { type: "answer-started"; turnId: string; round: number; attempt: number }
  | { type: "approval-requested"; turnId: string; approvalId: string }
  | { type: "tool-result"; turnId: string; callId: string }
  | { type: "turn-ended"; turnId: string; reason: "completed" | "stopped" | "failed" };
