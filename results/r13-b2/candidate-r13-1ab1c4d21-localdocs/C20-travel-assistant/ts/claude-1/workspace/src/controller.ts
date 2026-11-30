import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  Client, LongPollTimeoutError, Registry, RpcLockConflictError, Worker, openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import { answerStream, history, meta, TravelAssistantFlow, archiveKey } from "./flow.js";
import type { AnswerDelta, Msg, StateView } from "./types.js";

export interface HistoryPage { messages: Msg[]; nextCursor: string | null }

/** Starts the process (Worker + Client) and exposes every user action and the readable state. */
export class TravelController {
  private constructor(
    private readonly flow: TravelAssistantFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly cache: BlobCache,
  ) {}

  static async start(serverAddress: string, cacheDir?: string): Promise<TravelController> {
    const flow = new TravelAssistantFlow();
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: cacheDir ?? mkdtempSync(join(tmpdir(), "travel-cache-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) { await worker.close(); cache.close(); throw e; }
    return new TravelController(flow, new Client(registry, cache, { serverAddress }), worker, cache);
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.cache.close();
  }

  private id(employee: string): string { return `travel-${employee}`; }

  /** One conversation per employee, for years: started once, later calls attach to it. */
  async open(employee: string): Promise<string> {
    return this.client.startFlow(this.flow, this.id(employee), employee, {
      requestId: `start-${this.id(employee)}`, ignoreAlreadyStarted: true,
    });
  }

  private async retryLock<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!(e instanceof RpcLockConflictError) || i >= 20) throw e;
        await new Promise((r) => setTimeout(r, 50 * (i + 1)));
      }
    }
  }

  /** Queue a message. Pass the same clientMessageId when retrying a send. */
  async sendMessage(employee: string, text: string, clientMessageId: string = randomUUID()): Promise<string> {
    await this.open(employee);
    await this.client.invokeRPCWithOptions(this.flow.sendMessage, this.id(employee),
      { id: clientMessageId, text, sentAt: Date.now() }, { requestId: `send-${clientMessageId}` });
    return clientMessageId;
  }

  stopAnswer(employee: string): Promise<string> {
    return this.retryLock(() => this.client.invokeRPC(this.flow.stopAnswer, this.id(employee)));
  }

  decide(employee: string, requestId: string, approve: boolean): Promise<string> {
    return this.retryLock(() => this.client.invokeRPCWithOptions(this.flow.decide, this.id(employee),
      { requestId, approve }, { requestId: `decide-${requestId}-${approve}` }));
  }

  setModel(employee: string, model: "fast" | "careful"): Promise<string> {
    return this.client.invokeRPC(this.flow.setModel, this.id(employee), model);
  }

  /** Model, active turn, waiting approval, queued messages, history size. */
  getState(employee: string): Promise<StateView> {
    return this.client.invokeRPC(this.flow.getState, this.id(employee));
  }

  /** Newest page first; pass nextCursor back for older pages. Each page is one committed chunk. */
  async getHistoryPage(employee: string, cursor?: string): Promise<HistoryPage> {
    const id = this.id(employee);
    if (!cursor || cursor === "current") {
      const [m, cur] = await this.client.getAttributes(id, meta, history.instance("current"));
      const n = m?.archivedChunks ?? 0;
      return { messages: cur?.messages ?? [], nextCursor: n > 0 ? String(n - 1) : null };
    }
    const n = Number(cursor);
    const [chunk] = await this.client.getAttributes(id, history.instance(archiveKey(n)));
    return { messages: chunk?.messages ?? [], nextCursor: n > 0 ? String(n - 1) : null };
  }

  /** Long-polls the live answer text. Resume with the returned token. */
  async readAnswer(employee: string, token = "", timeoutMs = 15_000):
    Promise<{ timeout: true; token: string } | { timeout: false; token: string; value: AnswerDelta }> {
    try {
      const m = await this.client.readStream(this.id(employee), answerStream, token, timeoutMs);
      return { timeout: false, token: m.resumeToken, value: m.value };
    } catch (e) {
      if (e instanceof LongPollTimeoutError) return { timeout: true, token };
      throw e;
    }
  }
}
