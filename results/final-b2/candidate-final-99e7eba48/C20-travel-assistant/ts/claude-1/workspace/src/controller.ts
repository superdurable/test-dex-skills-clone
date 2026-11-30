// Minimal controller: starts the process, triggers every user action, reads its state.
// An HTTP layer would call these methods; authorization of the employee happens before this boundary.
import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  LongPollTimeoutError,
  RpcLockConflictError,
} from "@superdurable/dex";
import {
  TravelConversationFlow,
  answerText,
  historyChunks,
  turnEvents,
  type ConversationSnapshot,
  type HistoryPage,
  type StopResult,
} from "./flow.js";
import type { ModelChoice, TurnEvent } from "./types.js";

export interface ReloadView {
  readonly snapshot: ConversationSnapshot; // status, pending approval, queued messages, model
  readonly newestPage: HistoryPage; // newest history page; follow olderChunkKey for more
}

const flowIdFor = (employeeId: string): string => `travel-${employeeId}`;

export class TravelController {
  public constructor(
    private readonly client: Client,
    private readonly flow: TravelConversationFlow,
  ) {}

  /** Starts the employee's one conversation. Safe to call again: it attaches to the running one. */
  public async startConversation(employeeId: string): Promise<string> {
    const flowId = flowIdFor(employeeId);
    try {
      await this.client.startFlow(this.flow, flowId, undefined, {
        requestId: `start-${flowId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    return flowId;
  }

  /** The caller picks messageId (e.g. a UUID per send) so retries of the same send are dropped. */
  public async sendMessage(employeeId: string, messageId: string, text: string) {
    return this.client.invokeRPC(this.flow.sendUserMessage, flowIdFor(employeeId), { messageId, text });
  }

  public async decideApproval(employeeId: string, approvalId: string, approve: boolean) {
    return this.client.invokeRPC(this.flow.submitApprovalDecision, flowIdFor(employeeId), { approvalId, approve });
  }

  public async stop(employeeId: string, turnId?: string): Promise<StopResult> {
    return this.withLockRetry(() =>
      this.client.invokeRPC(this.flow.stopCurrentAnswer, flowIdFor(employeeId), { turnId }),
    );
  }

  public async setModel(employeeId: string, choice: ModelChoice) {
    return this.client.invokeRPC(this.flow.setModelPreference, flowIdFor(employeeId), choice);
  }

  /** One page of full history, newest first. Omit chunkKey for the newest page. */
  public async getHistoryPage(employeeId: string, chunkKey: string): Promise<HistoryPage> {
    return this.client.invokeRPCWithOptions(
      this.flow.getHistoryPage,
      flowIdFor(employeeId),
      { chunkKey },
      { loadAttributeMapInstances: [historyChunks.load(chunkKey)] },
    );
  }

  /** Everything a reloaded screen needs: saved history, waiting approval, queue, model. */
  public async getState(employeeId: string): Promise<ReloadView> {
    const flowId = flowIdFor(employeeId);
    const snapshot = await this.client.invokeRPC(this.flow.getConversationSnapshot, flowId);
    const newestPage = await this.getHistoryPage(employeeId, snapshot.newestChunkKey);
    return { snapshot, newestPage };
  }

  /**
   * Live answer text and turn events. Best effort: after a gap, reload with getState().
   * Yields until `signal` aborts. resumeTokens are returned so a caller can continue.
   */
  public async *watchAnswer(employeeId: string, signal: AbortSignal) {
    const flowId = flowIdFor(employeeId);
    let textToken = "";
    let eventToken = "";
    while (!signal.aborted) {
      const [text, event] = await Promise.all([
        this.client.readStream(flowId, answerText, textToken, 2_000).then((m) => ({ m })).catch(ignoreTimeout),
        this.client.readStream(flowId, turnEvents, eventToken, 2_000).then((m) => ({ m })).catch(ignoreTimeout),
      ]);
      if (text?.m) { textToken = text.m.resumeToken; yield { kind: "text" as const, delta: text.m.value }; }
      if (event?.m) { eventToken = event.m.resumeToken; yield { kind: "event" as const, event: JSON.parse(event.m.value) as TurnEvent }; }
    }
  }

  /** Waits (bounded) until the conversation is idle with an empty queue; for tests and scripts. */
  public async waitUntil(employeeId: string, predicate: (view: ReloadView) => boolean, timeoutMs = 30_000): Promise<ReloadView> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const view = await this.getState(employeeId);
      if (predicate(view)) return view;
      if (performance.now() > deadline) throw new Error("timed out waiting for conversation state");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  public async exists(employeeId: string): Promise<boolean> {
    try {
      await this.client.describeFlow(flowIdFor(employeeId));
      return true;
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return false;
      throw error;
    }
  }

  private async withLockRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }
}

function ignoreTimeout(error: unknown): undefined {
  if (error instanceof LongPollTimeoutError) return undefined;
  const code = (error as { code?: unknown } | undefined)?.code;
  if (error instanceof Error && /timeout|deadline/i.test(error.message)) return undefined;
  if (code !== undefined) return undefined; // best-effort stream: reload from state
  throw error;
}
