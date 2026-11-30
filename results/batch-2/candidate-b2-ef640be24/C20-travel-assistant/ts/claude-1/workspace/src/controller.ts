// Minimal controller: starts the assistant and exposes one method per user action and per read.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowNotActiveOrNotFoundError, FlowNotFoundError, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { TravelAssistantFlow, answerText, chunks, turnEvents } from "./flow.js";
import type { TravelServices } from "./services.js";
import type {
  AssistantSnapshot, DecisionResult, MessagesPage, ModelChoice, StopResult, TurnEvent,
} from "./types.js";

export interface ControllerOptions {
  readonly serverAddress: string;
  readonly services: TravelServices;
}

export class TravelAssistantController {
  private constructor(
    private readonly flow: TravelAssistantFlow,
    private readonly client: Client,
    private readonly stopRuntime: () => Promise<void>,
  ) {}

  /** Builds Worker and Client once per process. */
  public static async create(options: ControllerOptions): Promise<TravelAssistantController> {
    const flow = new TravelAssistantFlow(options.services);
    const registry = new Registry([flow]);
    const cacheDirectory = await mkdtemp(join(tmpdir(), "travel-assistant-"));
    const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
    return new TravelAssistantController(flow, client, async () => {
      await worker.close();
      await client.close();
      blobCache.close();
      await rm(cacheDirectory, { recursive: true, force: true });
    });
  }

  public stop(): Promise<void> { return this.stopRuntime(); }

  private flowId(employeeId: string): string { return `travel-assistant-${employeeId}`; }

  /** Retries an RPC that met a held lock; a lock is contention, not failure. */
  private async withLockRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      }
    }
  }

  // ------------------------------------------------------------ actions

  /** Idempotent: the one conversation of an employee starts once, however often this is called. */
  public async startConversation(employeeId: string): Promise<void> {
    await this.client.startFlow(this.flow, this.flowId(employeeId), undefined, {
      requestId: `start-${this.flowId(employeeId)}`,
      ignoreAlreadyStarted: true,
    });
  }

  /** `clientMessageId` makes a retry after a lost response queue the message only once. */
  public sendMessage(employeeId: string, text: string, clientMessageId: string = randomUUID()): Promise<string> {
    return this.client.invokeRPCWithOptions(this.flow.sendMessage, this.flowId(employeeId), text, { requestId: `send-${clientMessageId}` });
  }

  public stopAnswer(employeeId: string, turnId: string): Promise<StopResult> {
    return this.withLockRetry(() => this.client.invokeRPC(this.flow.stopAnswer, this.flowId(employeeId), { turnId })) as Promise<StopResult>;
  }

  public decideApproval(employeeId: string, approvalId: string, approve: boolean): Promise<DecisionResult> {
    return this.withLockRetry(() =>
      this.client.invokeRPC(this.flow.decideApproval, this.flowId(employeeId), { approvalId, approve })) as Promise<DecisionResult>;
  }

  public async setModelPreference(employeeId: string, choice: ModelChoice): Promise<void> {
    await this.withLockRetry(() => this.client.invokeRPC(this.flow.setModelPreference, this.flowId(employeeId), choice));
  }

  // ------------------------------------------------------------ reads

  /** Current turn, pending approval, queued messages, model preference. Safe to call on every reload. */
  public async getState(employeeId: string): Promise<AssistantSnapshot | undefined> {
    try {
      return await this.client.invokeRPC(this.flow.getAssistantState, this.flowId(employeeId));
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** One page of saved history, newest page first when `pageToken` is "current"; follow `olderPageToken`. */
  public getHistoryPage(employeeId: string, pageToken: string = "current"): Promise<MessagesPage> {
    return this.client.invokeRPCWithOptions(
      this.flow.getMessagesPage, this.flowId(employeeId), { pageToken },
      { loadAttributeMapInstances: [chunks.load(pageToken)] },
    );
  }

  /** Live words of the answer being written. Best effort: after a gap, re-read state and history. */
  public async readLiveText(employeeId: string, resumeToken = "", timeoutMs = 5_000): Promise<{ text: string; resumeToken: string }> {
    const message = await this.client.readStream(this.flowId(employeeId), answerText, resumeToken, timeoutMs);
    return { text: message.value, resumeToken: message.resumeToken };
  }

  public async readTurnEvent(employeeId: string, resumeToken = "", timeoutMs = 5_000): Promise<{ event: TurnEvent; resumeToken: string }> {
    const message = await this.client.readStream(this.flowId(employeeId), turnEvents, resumeToken, timeoutMs);
    return { event: message.value, resumeToken: message.resumeToken };
  }
}
