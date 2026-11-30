export type Model = "fast" | "careful";

export const toolFields = {
  search_flights: { required: ["origin", "destination"], optional: ["date"] },
  read_travel_policy: { required: [], optional: ["topic"] },
  book_flight: { required: ["flight_number"], optional: ["date"] },
  cancel_booking: { required: ["booking_number"], optional: [] },
} as const;

export type ToolName = keyof typeof toolFields;

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface RequestedTool {
  requestId: string;
  call: ToolCall;
  name: ToolName;
  args: Record<string, string>;
}

export function isCardAction(name: ToolName): boolean {
  return name === "book_flight" || name === "cancel_booking";
}

export interface ToolOutcome {
  status: "succeeded" | "declined" | "failed";
  data: unknown;
}

export interface QueuedMessage {
  turnId: string;
  text: string;
}

export interface HistoryEntry {
  seq: number;
  turnId: string;
  role: "user" | "assistant" | "tool";
  text: string;
  model?: Model;
  status?: "completed" | "stopped" | "failed";
  tool?: { request: RequestedTool; outcome: ToolOutcome };
}

export type Entry = Omit<HistoryEntry, "seq">;

export interface ActiveTurn {
  turnId: string;
  model: Model;
  phase: "writing" | "approval" | "lookup" | "card_action" | "settling";
  draft?: string;
  tool?: RequestedTool;
  outcome?: ToolOutcome;
}

export interface Conversation {
  employee: string;
  model: Model;
  phase: "idle" | "dispatching" | "archiving" | "active";
  queue: QueuedMessage[];
  active?: ActiveTurn;
  nextSeq: number;
  nextTurn: number;
  archivedThrough: number;
  summary: string;
  recent: HistoryEntry[];
}

export const recentToKeep = 12;
export const archiveThreshold = 28;
export const maxMessageBytes = 8192;
export const maxQueuedMessages = 128;

export function initialConversation(employee: string): Conversation {
  return {
    employee,
    model: "fast",
    phase: "idle",
    queue: [],
    nextSeq: 1,
    nextTurn: 1,
    archivedThrough: 0,
    summary: "",
    recent: [],
  };
}

export function append(state: Conversation, entry: Entry): void {
  state.recent.push({ ...entry, seq: state.nextSeq++ });
}
