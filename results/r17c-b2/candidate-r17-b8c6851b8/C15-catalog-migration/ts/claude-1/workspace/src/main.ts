import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache, FlowNotFoundError } from "@superdurable/dex";
import {
  CatalogMigrationFlow, recordsRead, recordsWritten, readFinished, resultCodec,
  type CatalogRecord, type Services,
} from "./migration-flow.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

async function http_(method: string, url: string, signal: AbortSignal, body?: unknown): Promise<any> {
  const res = await fetch(url, {
    method, signal, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(json)}`);
  return json;
}

const services: Services = {
  fetchPage: (branchId, cursor, signal) => {
    const q = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    return http_("GET", `${servicesUrl}/old-catalog/branches/${encodeURIComponent(branchId)}/export${q}`, signal);
  },
  writeRecord: async (branchId, r: CatalogRecord, signal) => {
    await http_("POST", `${servicesUrl}/new-catalog/records`, signal, {
      record_number: r.record_number, branch_id: branchId, title: r.title,
      refers_to_record_number: r.refers_to_record_number,
    });
  },
};

const flow = new CatalogMigrationFlow(services);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "migration-cache-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (n: string) => `migration-${n}`;

async function state(n: string) {
  const id = flowId(n);
  const [read, written, finished] = await client.getAttributes(id, recordsRead, recordsWritten, readFinished);
  const info = await client.describeFlow(id);
  const out: any = {
    migrationNumber: n, status: info.status,
    recordsRead: Number(read ?? 0n), recordsWritten: Number(written ?? 0n), readingFinished: finished === "true",
  };
  if (info.status === "completed") {
    const r = await client.waitForFlow(id, 5_000);
    if (r.status === "completed") out.result = r.singleOutput(resultCodec);
  }
  return out;
}

// Controller:  POST /migrations {migrationNumber, branchId}   GET /migrations/:number
const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const m = /^\/migrations\/([^/]+)$/.exec(req.url ?? "");
    if (req.method === "POST" && req.url === "/migrations") {
      let raw = ""; for await (const c of req) raw += c;
      const { migrationNumber, branchId } = JSON.parse(raw);
      if (!migrationNumber || !branchId) return send(400, { error: "migrationNumber and branchId required" });
      const n = String(migrationNumber);
      // Same request ID per migration number: a repeated start attaches to the existing run.
      const runId = await client.startFlow(flow, flowId(n), { migrationNumber: n, branchId }, {
        requestId: `start-migration-${n}`, ignoreAlreadyStarted: true,
      });
      return send(202, { migrationNumber: n, runId });
    }
    if (req.method === "GET" && m) return send(200, await state(decodeURIComponent(m[1])));
    send(404, { error: "not found" });
  } catch (e: any) {
    send(e instanceof FlowNotFoundError ? 404 : 500, { error: String(e?.message ?? e) });
  }
});
server.listen(port, () => console.log(`controller on :${port}`));

let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
