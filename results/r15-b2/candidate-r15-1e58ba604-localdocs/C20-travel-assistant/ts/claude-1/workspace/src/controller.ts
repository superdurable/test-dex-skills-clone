import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { TravelAssistantFlow, type Snapshot } from "./flow.js";
import { answer, history, seqKey, type AnswerDelta, type Msg } from "./types.js";

export const flowIdFor = (employee: string): string => `travel-assistant-${employee}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wires Worker + Client for one process and exposes every user action and every read. */
export class TravelController {
  private constructor(
    readonly flow: TravelAssistantFlow,
    readonly client: Client,
    private readonly worker: Worker,
    private readonly closeCache: () => void,
  ) {}

  static async start(serverAddress: string): Promise<TravelController> {
    const flow = new TravelAssistantFlow();
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "travel-blob-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) {
      await worker.close();
      blobCache.close();
      throw e;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new TravelController(flow, client, worker, () => blobCache.close());
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeCache();
  }

  /** Starts the employee's one long-lived conversation; repeating it attaches to the same run. */
  async startConversation(employee: string): Promise<string> {
    return this.client.startFlow(this.flow, flowIdFor(employee), { employee }, {
      requestId: `start-${flowIdFor(employee)}`,
      ignoreAlreadyStarted: true,
    });
  }

  /** Queues a message. `messageId` makes a repeated call (lost response) one message. */
  async sendMessage(employee: string, text: string, messageId: string = randomUUID()) {
    const out = await this.withBusyRetry(() => this.client.invokeRPCWithOptions(
      this.flow.sendMessage, flowIdFor(employee), { id: messageId, text, sentAt: new Date().toISOString() }, { requestId: `msg-${messageId}` }));
    return { messageId, ...out };
  }

  /** Stop the current answer. */
  stop_(employee: string) {
    return this.withBusyRetry(() => this.client.invokeRPC(this.flow.stopAnswer, flowIdFor(employee)));
  }

  /** Approve or decline the exact pending request. */
  decide(employee: string, requestId: string, approve: boolean) {
    return this.withBusyRetry(() => this.client.invokeRPCWithOptions(
      this.flow.decideApproval, flowIdFor(employee), { requestId, approve }, { requestId: `decision-${requestId}-${approve}` }));
  }

  setModel(employee: string, model: string) {
    return this.client.invokeRPC(this.flow.setModel, flowIdFor(employee), { model });
  }

  /** Status, pending approval, waiting (queued) messages, model choice. */
  snapshot(employee: string): Promise<Snapshot> {
    return this.client.invokeRPC(this.flow.getSnapshot, flowIdFor(employee));
  }

  /** Saved history, newest page first when `before` is omitted. Pages are fixed ranges of sequence numbers. */
  async historyPage(employee: string, before?: number, limit = 50): Promise<{ messages: Msg[]; nextBefore: number | null }> {
    limit = Math.max(1, Math.min(limit, 200));
    const end = before ?? (await this.snapshot(employee)).nextSeq; // exclusive
    const start = Math.max(0, end - limit);
    const messages: Msg[] = [];
    for (let s = start; s < end; s += 50) {
      const reads = [] as ReturnType<typeof history.instance>[];
      for (let q = s; q < Math.min(end, s + 50); q++) reads.push(history.instance(seqKey(q)));
      const values = await this.client.getAttributes(flowIdFor(employee), ...(reads as [typeof reads[0], ...typeof reads]));
      for (const v of values as (Msg | undefined)[]) if (v) messages.push(v);
    }
    return { messages, nextBefore: start > 0 ? start : null };
  }

  /** Text of the answer being written right now (empty when none), rebuilt from the Stream. */
  async liveAnswer(employee: string): Promise<{ turnId: string; text: string }> {
    const snap = await this.snapshot(employee);
    if (snap.status !== "running") return { turnId: snap.turnId, text: "" };
    const page = await this.client.listStreamMessages(flowIdFor(employee), answer, 100, "");
    const mine = [...page.messages].reverse().map((m) => m.value as AnswerDelta).filter((d) => d.turnId === snap.turnId);
    const attempt = Math.max(-1, ...mine.map((d) => d.attempt));
    const text = mine.filter((d) => d.attempt === attempt).map((d) => d.delta ?? "").join("");
    return { turnId: snap.turnId, text };
  }

  /** Long-poll the live Stream from a resume token. */
  async readLive(employee: string, resumeToken?: string, timeoutMs = 20_000) {
    try {
      const m = await this.client.readStream(flowIdFor(employee), answer, resumeToken, timeoutMs);
      return { message: m.value as AnswerDelta, resumeToken: m.resumeToken };
    } catch (e) {
      if ((e as Error).name === "LongPollTimeoutError") return { message: null, resumeToken: resumeToken ?? "" };
      throw e;
    }
  }

  /** A lock conflict means a Step is committing the same state for a moment; nothing was recorded, so retry. */
  private async withBusyRetry<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await call(); } catch (e) {
        if (!(e instanceof RpcLockConflictError) || attempt >= 40) throw e;
        await sleep(Math.min(50 * (attempt + 1), 500));
      }
    }
  }
}
