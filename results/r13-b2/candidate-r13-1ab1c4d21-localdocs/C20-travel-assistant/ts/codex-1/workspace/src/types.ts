export type Model = "fast" | "careful";

export interface UserMessage {
  id: string;
  text: string;
  receivedAt: string;
}

export interface ModelToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ModelToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type ReadRequest =
  | { name: "search_flights"; args: { origin: string; destination: string; date?: string } }
  | { name: "read_travel_policy"; args: { topic?: string } };

export type FinancialRequest =
  | { name: "book_flight"; args: { flight_number: string; date?: string } }
  | { name: "cancel_booking"; args: { booking_number: string } };

export type Approval = FinancialRequest & { requestId: string; reference: string };

export interface Outcome {
  status: "succeeded" | "rejected" | "unknown" | "skipped";
  result: unknown;
}

export type Entry =
  | { kind: "user"; message: UserMessage }
  | { kind: "assistant"; text: string; model: Model; toolCalls?: ModelToolCall[] }
  | { kind: "approval"; request: Approval; decision: "approved" | "denied" | "stopped" }
  | { kind: "tool"; callId: string; name: string; requestId?: string; outcome: Outcome }
  | { kind: "status"; status: "stopped" | "failed"; text: string };

export type HistoryMessage = Entry & { sequence: number; turnId: string };

export interface Turn {
  id: string;
  model: Model;
  phase: "generating" | "planning" | "reading" | "approval" | "financial" | "stopping" | "archiving";
  round: number;
  entries: Entry[];
  pendingCalls: ModelToolCall[];
  approval?: Approval;
  readRequest?: ReadRequest;
}

export interface Memory {
  summary: string;
  recent: ChatMessage[][];
  archivedThrough: number;
}

export interface Preview {
  turnId: string;
  round: number;
  attempt: number;
  generationId: string;
  text: string;
}

export function asChat(entries: Entry[]): ChatMessage[] {
  // Close any tool-call sequence before adding the assistant's stop or failure marker.
  const ordered = [...entries.filter(entry => entry.kind !== "status"), ...entries.filter(entry => entry.kind === "status")];
  return ordered.flatMap((entry): ChatMessage[] => {
    switch (entry.kind) {
      case "user":
        return [{ role: "user", content: entry.message.text }];
      case "assistant":
        return [{
          role: "assistant", content: entry.text || (entry.toolCalls ? null : ""),
          ...(entry.toolCalls ? { tool_calls: entry.toolCalls } : {}),
        }];
      case "tool":
        return [{ role: "tool", tool_call_id: entry.callId, content: JSON.stringify(entry.outcome) }];
      case "status":
        return [{ role: "assistant", content: entry.text }];
      case "approval":
        return [];
    }
  });
}
