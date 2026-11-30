import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowNotFoundError, IdReusePolicy, LongPollTimeoutError, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { CatalogMigrationFlow, recordsRead, recordsWritten, type MigrationResult } from "./catalog-migration-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

const flow = new CatalogMigrationFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "catalog-migration-")), maxBytes: 1 << 30 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (n: string) => `migration-${n}`;

// Controller. User actions:
//   POST /migrations            {"migrationNumber","branchId"}  start (repeating the same start is safe)
//   GET  /migrations/:number                                    state: status, recordsRead, recordsWritten, result
async function state(n: string) {
  try {
    const info = await client.describeFlow(flowId(n));
    const [read, written] = await client.getAttributes(flowId(n), recordsRead, recordsWritten);
    const out: Record<string, unknown> = {
      migrationNumber: n, status: info.status,
      recordsRead: Number(read ?? 0n), recordsWritten: Number(written ?? 0n),
    };
    if (String(info.status).toLowerCase() === "completed") {
      try {
        const result = await client.waitForFlow(flowId(n), 5_000);
        out.report = result.singleOutput<MigrationResult>();
      } catch (e) { if (!(e instanceof LongPollTimeoutError)) throw e; }
    }
    return { code: 200, body: out };
  } catch (e) {
    if (e instanceof FlowNotFoundError) return { code: 404, body: { error: "migration not found" } };
    throw e;
  }
}

async function readBody(req: IncomingMessage): Promise<any> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
}

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const m = /^\/migrations\/([^/]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && req.url === "/migrations") {
      const { migrationNumber, branchId } = await readBody(req);
      if (!migrationNumber || !branchId) return send(400, { error: "migrationNumber and branchId required" });
      const n = String(migrationNumber);
      await client.startFlow(flow, flowId(n), { migrationNumber: n, branchId: String(branchId) }, {
        requestId: `start-${flowId(n)}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return send(202, { migrationNumber: n });
    }
    if (req.method === "GET" && m) { const r = await state(decodeURIComponent(m[1])); return send(r.code, r.body); }
    send(404, { error: "not found" });
  } catch (e) {
    send(500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

async function shutdown() {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
