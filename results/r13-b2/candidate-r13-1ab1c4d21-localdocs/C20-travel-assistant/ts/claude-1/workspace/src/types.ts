import { jsonCodec } from "@superdurable/dex";

export type Role = "user" | "assistant" | "tool";
export interface ToolCall { id: string; name: string; arguments: string }
export interface Msg {
  seq: number;
  role: Role;
  content: string | null;
  toolCall?: ToolCall;
  toolCallId?: string;
  at: number;
}
export interface Chunk { messages: Msg[] }
export interface Meta { nextSeq: number; archivedChunks: number }
export interface Ctx { summary: string; summarizedThrough: number; recent: Msg[] }
export interface Pending { requestId: string; tool: string; args: string; toolCallId: string; decided: boolean }
export interface InFlight { requestId: string; tool: string; toolCallId: string }
export interface Turn {
  turnId: number;
  active: boolean;
  model: "fast" | "careful";
  employee: string;
  stopRequested: boolean;
  rounds: number;
  pending?: Pending;
  inFlight?: InFlight;
}
export interface Queued { id: string; text: string; sentAt: number }
export interface Decision { requestId: string; approve: boolean }
export interface AnswerDelta { turnId: number; attempt: number; delta: string }

export type ModelName = "fast" | "careful";

export const msgCodec = jsonCodec<Chunk>();
export const metaCodec = jsonCodec<Meta>();
export const ctxCodec = jsonCodec<Ctx>();
export const turnCodec = jsonCodec<Turn>();
export const queuedCodec = jsonCodec<Queued>();
export const decisionCodec = jsonCodec<Decision>();
export const deltaCodec = jsonCodec<AnswerDelta>();

export interface StateView {
  model: ModelName;
  nextSeq: number;
  archivedChunks: number;
  summary: string;
  turn?: Turn;
  queued: Queued[];
}
export const stateCodec = jsonCodec<StateView>();
