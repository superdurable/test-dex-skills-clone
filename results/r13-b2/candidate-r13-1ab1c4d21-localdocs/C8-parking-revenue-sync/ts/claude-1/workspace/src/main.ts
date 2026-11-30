import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { ParkingTreasuryFlow, agreementState, summarize } from "./flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

const flow = new ParkingTreasuryFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "parking-blob-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function withLockRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); } catch (e) {
      if (!(e instanceof RpcLockConflictError) || attempt >= 8) throw e;
      await sleep(100 * (attempt + 1));
    }
  }
}

async function status(id: string) {
  const [state] = await client.getAttributes(id, agreementState);
  if (!state) return undefined;
  const info = await client.describeFlow(id);
  return { agreementId: id, flowStatus: info.status, ...summarize(state) };
}

function send(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}
async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

// POST /agreements {agreementId,totalExports}   GET /agreements/:id
// POST /agreements/:id/run-next-now | skip-next
// POST /agreements/:id/exports/:n/retry | skip
const server = http.createServer(async (req, res) => {
  try {
    const parts = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean);
    if (parts[0] !== "agreements") return send(res, 404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const { agreementId, totalExports } = await readBody(req);
      if (!agreementId || !Number.isInteger(totalExports) || totalExports < 1) return send(res, 400, { error: "agreementId and positive integer totalExports required" });
      try {
        await client.startFlow(flow, agreementId, { totalExports }, { requestId: `start-${agreementId}`, ignoreAlreadyStarted: true });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(res, 409, { error: "agreement already exists" });
        throw e;
      }
      return send(res, 202, { agreementId });
    }
    const id = decodeURIComponent(parts[1] ?? "");
    if (req.method === "GET" && parts.length === 2) {
      const s = await status(id);
      return s ? send(res, 200, s) : send(res, 404, { error: "unknown agreement (or not initialised yet)" });
    }
    if (req.method === "POST" && parts.length === 3 && parts[2] === "run-next-now") {
      const r = await withLockRetry(() => client.invokeRPC(flow.runNextExportNow, id));
      return send(res, r.ok ? 200 : 409, r);
    }
    if (req.method === "POST" && parts.length === 3 && parts[2] === "skip-next") {
      const r = await withLockRetry(() => client.invokeRPC(flow.skipNextExport, id));
      return send(res, r.ok ? 200 : 409, r);
    }
    if (req.method === "POST" && parts.length === 5 && parts[2] === "exports" && (parts[4] === "retry" || parts[4] === "skip")) {
      const exportNumber = Number(parts[3]);
      const r = await withLockRetry(() => client.invokeRPC(flow.resolveFailedExport, id, { exportNumber, decision: parts[4] as "retry" | "skip" }));
      return send(res, r.ok ? 200 : 409, r);
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof FlowNotActiveOrNotFoundError) return send(res, 404, { error: "agreement not running or not found" });
    if (e instanceof RpcLockConflictError) return send(res, 503, { error: "busy, retry" });
    send(res, 500, { error: String(e) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));

async function shutdown() {
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
