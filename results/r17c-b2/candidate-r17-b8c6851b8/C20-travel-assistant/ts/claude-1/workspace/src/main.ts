import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, RpcLockConflictError, IdReusePolicy, InitialAttribute, LongPollTimeoutError, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { answer, meta, messages, modelChoice, recent, turn, TravelAssistantFlow } from "./flow.js";
import { msgKey, type Msg } from "./model.js";

/**
 * Controller: starts a conversation, performs every user action, reads state.
 *
 *   POST /employees/:id/start                      start (or attach to) the employee's one conversation
 *   POST /employees/:id/messages   {text,messageId?}  send a message (queued if an answer is running)
 *   POST /employees/:id/stop       {turnId?}          Stop the current answer
 *   POST /employees/:id/approvals  {callId,approve}   approve / deny the waiting booking or cancellation
 *   PUT  /employees/:id/model      {model}            "fast" | "careful", applies from the next answer
 *   GET  /employees/:id/state                         status, model, waiting approval, queued messages, recent window
 *   GET  /employees/:id/history?before=&limit=        saved history, one page (newest page first)
 *   GET  /employees/:id/stream?resume=&timeoutMs=     next live answer chunk (long poll)
 */
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const flow = new TravelAssistantFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({
  directory: process.env.BLOB_CACHE_DIR ?? mkdtempSync(join(tmpdir(), "travel-blob-")),
  maxBytes: 256 << 20,
});
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (employee: string) => `travel-${employee}`;

async function start(employee: string): Promise<string> {
  return client.startFlow(flow, flowId(employee), employee, {
    requestId: `start-${employee}`, // repeated start attaches to the same conversation
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [InitialAttribute.of(modelChoice, "fast")],
  });
}

async function readState(employee: string) {
  const id = flowId(employee);
  const [m, r, t, model] = await client.getAttributes(id, meta, recent, turn, modelChoice);
  const queued = await client.invokeRPC(flow.getQueuedMessages, id);
  const info = await client.describeFlow(id);
  return {
    flowStatus: info.status,
    model: model ?? "fast",
    summary: m?.summary ?? "",
    messageCount: m?.nextSeq ?? 0,
    answering: t?.status === "active",
    turn: t ?? null,
    awaitingApproval: t?.pendingApproval && !t.pendingApproval.decided && !t.stopRequested ? t.pendingApproval : null,
    queued,
    recent: r ?? [],
  };
}

/** Pages of up to `limit` messages; `before` is a sequence number (exclusive). Omit it for the newest page. */
async function readHistory(employee: string, before: number | undefined, limit: number) {
  const id = flowId(employee);
  const [m] = await client.getAttributes(id, meta);
  const total = m?.nextSeq ?? 0;
  const end = Math.min(before ?? total, total);
  const from = Math.max(0, end - limit);
  if (end <= from) return { total, messages: [] as Msg[], nextBefore: null };
  const reads = [];
  for (let s = from; s < end; s++) reads.push(messages.instance(msgKey(s)));
  const values = await client.getAttributes(id, ...(reads as [(typeof reads)[0], ...typeof reads]));
  return { total, messages: (values as (Msg | undefined)[]).filter((x): x is Msg => !!x), nextBefore: from > 0 ? from : null };
}

async function readStream(employee: string, resume: string, timeoutMs: number) {
  try {
    const msg = await client.readStream(flowId(employee), answer, resume || undefined, timeoutMs);
    return { message: msg.value, resume: msg.resumeToken };
  } catch (e) {
    if (e instanceof LongPollTimeoutError) return { message: null, resume };
    throw e;
  }
}

/** A lock conflict means the Flow was busy; nothing ran, so asking again is safe. */
async function retryBusy<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); } catch (e) {
      if (!(e instanceof RpcLockConflictError) || attempt >= 5) throw e;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function route(req: IncomingMessage, url: URL): Promise<unknown> {
  const match = url.pathname.match(/^\/employees\/([^/]+)\/([a-z]+)$/);
  if (!match) throw Object.assign(new Error("not found"), { status: 404 });
  const employee = decodeURIComponent(match[1]!);
  const action = match[2]!;
  const id = flowId(employee);
  const method = req.method ?? "GET";
  if (method === "POST" && action === "start") return { runId: await start(employee) };
  if (method === "POST" && action === "messages") {
    const b = await body(req);
    if (typeof b.text !== "string" || !b.text) throw Object.assign(new Error("text required"), { status: 400 });
    await start(employee);
    const messageId = typeof b.messageId === "string" && b.messageId ? b.messageId : randomUUID();
    // The message ID is the RPC request ID: a retried send is applied once.
    await client.invokeRPCWithOptions(flow.sendMessage, id, { messageId, text: b.text, sentAt: new Date().toISOString() }, { requestId: `msg-${messageId}` });
    return { messageId };
  }
  if (method === "POST" && action === "stop") {
    const b = await body(req);
    return retryBusy(() => client.invokeRPC(flow.stopAnswer, id, typeof b.turnId === "string" ? b.turnId : ""));
  }
  if (method === "POST" && action === "approvals") {
    const b = await body(req);
    return retryBusy(() => client.invokeRPC(flow.decideApproval, id, { callId: String(b.callId), approved: b.approve === true }));
  }
  if (method === "PUT" && action === "model") {
    const b = await body(req);
    return { model: await client.invokeRPC(flow.setModel, id, String(b.model)) };
  }
  if (method === "GET" && action === "state") return readState(employee);
  if (method === "GET" && action === "history") {
    const before = url.searchParams.get("before");
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
    return readHistory(employee, before === null ? undefined : Number(before), limit);
  }
  if (method === "GET" && action === "stream") {
    return readStream(employee, url.searchParams.get("resume") ?? "", Math.min(30_000, Number(url.searchParams.get("timeoutMs") ?? 10_000)));
  }
  throw Object.assign(new Error("not found"), { status: 404 });
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  route(req, url).then(
    (out) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out)); },
    (err: any) => {
      res.writeHead(err?.status ?? 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(err?.message ?? err), type: err?.constructor?.name }));
    },
  );
});
server.listen(port, () => console.log(`controller listening on :${port}`));

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
