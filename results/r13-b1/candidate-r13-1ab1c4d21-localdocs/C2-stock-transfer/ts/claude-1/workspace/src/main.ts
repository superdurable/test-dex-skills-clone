import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, FlowAlreadyStartedError, IdReusePolicy, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TransferFlow, transferDetail, transferStatus } from "./transfer-flow.js";
import type { TransferData } from "./warehouse.js";

// Controller: POST /transfers (start), GET /transfers/:id (read state). Env: DEX_FLOW_SERVICE_ADDRESS, PORT.
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const flow = new TransferFlow();
const registry = new Registry([flow]);
const cacheDir = mkdtempSync(join(tmpdir(), "transfer-blobs-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

async function readState(id: string) {
  try {
    const [status, detail] = await client.getAttributes(id, transferStatus, transferDetail);
    return { transferId: id, status: status ?? "in_progress", detail: detail ?? "" };
  } catch (e: any) {
    if (/not.?found/i.test(`${e?.name} ${e?.message}`)) return undefined;
    throw e;
  }
}

const json = (res: any, code: number, body: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const m = url.pathname.match(/^\/transfers\/([^/]+)$/);
    if (req.method === "POST" && url.pathname === "/transfers") {
      let raw = ""; for await (const c of req) raw += c;
      const b = JSON.parse(raw);
      const ok = (k: string) => typeof b[k] === "string" && b[k].length > 0;
      if (!ok("source") || !ok("destination") || !ok("product") || typeof b.quantity !== "number")
        return json(res, 400, { error: "source, destination, product (strings) and quantity (number) are required" });
      // The transfer id is the Flow ID; a caller-supplied id makes repeated submissions one transfer.
      const transferId: string = typeof b.transferId === "string" && b.transferId ? b.transferId : `transfer-${crypto.randomUUID()}`;
      const data: TransferData = { transferId, source: b.source, destination: b.destination, product: b.product,
        quantity: b.quantity, ...(typeof b.note === "string" ? { note: b.note } : {}) };
      try {
        await client.startFlow(flow, transferId, data, {
          requestId: `start-${transferId}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        });
      } catch (e) { if (!(e instanceof FlowAlreadyStartedError)) throw e; }
      return json(res, 202, await readState(transferId));
    }
    if (req.method === "GET" && m) {
      const s = await readState(decodeURIComponent(m[1]!));
      return s ? json(res, 200, s) : json(res, 404, { error: "unknown transfer" });
    }
    json(res, 404, { error: "not found" });
  } catch (e: any) {
    json(res, 500, { error: String(e?.message ?? e) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller on http://127.0.0.1:${port}`));

let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  rmSync(cacheDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
