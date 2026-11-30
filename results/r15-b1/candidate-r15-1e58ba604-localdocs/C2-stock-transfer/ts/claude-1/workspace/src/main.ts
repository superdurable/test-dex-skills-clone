import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { TransferFlow, detailAttr, stageAttr, statusAttr, type TransferRequest } from "./transfer-flow.js";
import { WarehouseClient } from "./warehouse.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const flow = new TransferFlow(new WarehouseClient(servicesUrl));
const registry = new Registry([flow]);
const cacheDir = await mkdtemp(join(tmpdir(), "transfers-cache-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (e) {
  await worker.close(); blobCache.close(); throw e;
}
const client = new Client(registry, blobCache, { serverAddress });

async function readState(transferId: string) {
  try {
    const [status, stage, detail] = await client.getAttributes(transferId, statusAttr, stageAttr, detailAttr);
    return { transferId, status: status ?? "in_progress", stage: stage ?? "not-started", detail };
  } catch (e) {
    if (e instanceof FlowNotFoundError) return undefined;
    throw e;
  }
}

// POST /transfers {transferId, source, destination, product, quantity, note?}  -> starts (idempotent per transferId)
// GET  /transfers/:id                                                           -> {status: in_progress|completed|refused|failed, ...}
const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/transfers") {
      let raw = ""; for await (const c of req) raw += c;
      const b = JSON.parse(raw) as Partial<TransferRequest>;
      if (!b.transferId || !b.source || !b.destination || !b.product || typeof b.quantity !== "number") {
        return send(400, { error: "transferId, source, destination, product, quantity required" });
      }
      const request: TransferRequest = { transferId: b.transferId, source: b.source, destination: b.destination, product: b.product, quantity: b.quantity, note: b.note };
      try {
        await client.startFlow(flow, request.transferId, request, {
          requestId: `start-${request.transferId}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(statusAttr, "in_progress")],
        });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(409, { error: "transferId already used" });
        throw e;
      }
      return send(202, await readState(request.transferId));
    }
    const m = /^\/transfers\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const s = await readState(decodeURIComponent(m[1]!));
      return s ? send(200, s) : send(404, { error: "unknown transfer" });
    }
    send(404, { error: "not found" });
  } catch (e) {
    send(500, { error: String(e) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller on http://127.0.0.1:${port}`));

async function stop() {
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  await rm(cacheDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
