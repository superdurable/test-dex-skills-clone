import { createServer } from "node:http";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TransferController } from "./controller.js";
import type { TransferRequest } from "./transfer-flow.js";
import { WarehouseTransferFlow } from "./transfer-flow.js";
import { fakeWarehouseSystem } from "./warehouse.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const flow = new WarehouseTransferFlow(fakeWarehouseSystem);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: process.env.BLOB_CACHE_DIR ?? ".blob-cache", maxBytes: 1 << 28 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (failure) {
  await worker.close();
  blobCache.close();
  throw failure;
}
const client = new Client(registry, blobCache, { serverAddress });
const controller = new TransferController(client, flow);

async function readBody(req: import("node:http").IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// POST /transfers  {transferId, productId, sourceWarehouseId, destinationWarehouseId, quantity, note?}
// GET  /transfers/:transferId
const server = createServer((req, res) => {
  void (async () => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "POST" && url.pathname === "/transfers") {
        const b = (await readBody(req)) as Partial<TransferRequest>;
        if (
          typeof b.transferId !== "string" || !b.transferId || typeof b.productId !== "string" ||
          typeof b.sourceWarehouseId !== "string" || typeof b.destinationWarehouseId !== "string" ||
          typeof b.quantity !== "number"
        ) {
          return send(400, { error: "invalid transfer request" });
        }
        return send(202, await controller.requestTransfer(b as TransferRequest));
      }
      const match = /^\/transfers\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && match) {
        const state = await controller.getTransferState(decodeURIComponent(match[1]!));
        return state ? send(200, state) : send(404, { error: "unknown transfer" });
      }
      send(404, { error: "not found" });
    } catch (error: unknown) {
      send(500, { error: error instanceof Error ? error.message : "internal error" });
    }
  })();
});
server.listen(port);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
