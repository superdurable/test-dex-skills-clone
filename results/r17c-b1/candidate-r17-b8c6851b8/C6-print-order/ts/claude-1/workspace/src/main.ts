import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, FlowAlreadyStartedError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { PrintOrderFlow, orderStatus, packingSummary, type PrintOrder } from "./order-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const flow = new PrintOrderFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "print-shop-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const send = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/orders") {
      let raw = "";
      for await (const c of req) raw += c;
      const order = JSON.parse(raw) as PrintOrder;
      if (!order.orderNumber || !Array.isArray(order.photos) || order.photos.length < 1 || order.photos.length > 200) {
        return send(res, 400, { error: "order needs orderNumber and 1-200 photos" });
      }
      try {
        // Flow ID = order number; request ID makes a repeated submit idempotent.
        await client.startFlow(flow, `order-${order.orderNumber}`, order, {
          requestId: `start-${order.orderNumber}`,
          ignoreAlreadyStarted: true,
        });
      } catch (e) {
        if (!(e instanceof FlowAlreadyStartedError)) throw e;
      }
      return send(res, 202, { orderNumber: order.orderNumber });
    }
    const m = /^\/orders\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const [status, summary] = await client.getAttributes(`order-${decodeURIComponent(m[1])}`, orderStatus, packingSummary);
      if (status === undefined) return send(res, 404, { error: "unknown order" });
      return send(res, 200, { status, packingSummary: summary ?? null });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller on :${port}`));

const stop = async () => {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
