import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { ParkingSyncFlow, progress } from "./parking-sync-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

const flow = new ParkingSyncFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: process.env.BLOB_CACHE_DIR ?? mkdtempSync(join(tmpdir(), "parking-sync-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (agreementId: string) => `parking-sync-${agreementId}`;

async function withLockRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (!(e instanceof RpcLockConflictError) || i >= 8) throw e;
      await new Promise((r) => setTimeout(r, 100 * 2 ** i));
    }
  }
}

async function readState(agreementId: string) {
  const id = flowId(agreementId);
  const info = await client.describeFlow(id);
  const [p] = await client.getAttributes(id, progress);
  return {
    agreementId, status: info.status,
    totalExports: p?.totalExports, scheduledExports: p?.scheduledCount ?? 0,
    exportsDone: (p?.bookedCount ?? 0) + (p?.skippedCount ?? 0),
    booked: p?.bookedCount ?? 0, skipped: p?.skippedCount ?? 0,
    failedAwaitingDecision: p?.awaitingDecision ?? [],
    bookings: p?.bookings ?? {}, skippedExports: p?.skipped ?? [],
  };
}

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = async (req: http.IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean); // agreements/:id/...
    if (parts[0] !== "agreements") return json(res, 404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const b = await readBody(req);
      if (!b.agreementId || !Number.isInteger(b.totalExports) || b.totalExports < 1) {
        return json(res, 400, { error: "agreementId and positive integer totalExports required" });
      }
      const input = { agreementId: String(b.agreementId), totalExports: b.totalExports, intervalSeconds: b.intervalSeconds };
      try {
        await client.startFlow(flow, flowId(input.agreementId), input, {
          requestId: `start-${input.agreementId}`, ignoreAlreadyStarted: true,
        });
      } catch (e) {
        if (!(e instanceof FlowAlreadyStartedError)) throw e;
      }
      return json(res, 201, await readState(input.agreementId));
    }
    const id = parts[1];
    if (!id) return json(res, 404, { error: "not found" });
    const action = parts[2];
    if (req.method === "GET" && !action) return json(res, 200, await readState(id));
    if (req.method === "POST" && action === "run-now") {
      return json(res, 200, { accepted: await withLockRetry(() => client.invokeRPC(flow.requestRunNow, flowId(id))) });
    }
    if (req.method === "POST" && action === "skip-next") {
      return json(res, 200, { accepted: await withLockRetry(() => client.invokeRPC(flow.requestSkipNext, flowId(id))) });
    }
    if (req.method === "POST" && action === "failures" && (parts[4] === "retry" || parts[4] === "skip")) {
      const n = Number(parts[3]);
      const accepted = await withLockRetry(() =>
        client.invokeRPC(flow.decideFailedExport, flowId(id), { exportNumber: n, decision: parts[4] as "retry" | "skip" }));
      return json(res, accepted ? 200 : 409, { accepted, error: accepted ? undefined : "export is not waiting for a decision" });
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
