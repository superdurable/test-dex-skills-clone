import http from "node:http";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  PurchaseOrderFlow, fulfilmentAttr, noteAttr, outcomeAttr, type FulfilmentGateway,
} from "./purchase-order-flow.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const gateway: FulfilmentGateway = {
  async handOver(purchaseOrderNumber, signal) {
    const res = await fetch(`${servicesUrl}/fulfilment/purchase-orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purchase_order_number: purchaseOrderNumber }),
      signal,
    });
    if (!res.ok) throw new Error(`fulfilment responded ${res.status}`);
    return ((await res.json()) as { fulfilment_number: string }).fulfilment_number;
  },
};

const flow = new PurchaseOrderFlow(gateway);
const registry = new Registry([flow]);
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "po-cache-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (n: string) => `purchase-order-${n}`;

async function readState(n: string) {
  const [outcome, note, fulfilmentNumber] = await client.getAttributes(
    flowId(n), outcomeAttr, noteAttr, fulfilmentAttr);
  return { purchaseOrderNumber: n, outcome, note, fulfilmentNumber };
}

async function answer(n: string, kind: "confirm" | "decline" | "cancel", note: string) {
  const rpc = kind === "confirm" ? flow.confirmPurchaseOrder
    : kind === "decline" ? flow.declinePurchaseOrder : flow.cancelPurchaseOrder;
  try {
    const result = await client.invokeRPC(rpc, flowId(n), note);
    return result === "accepted" ? { status: 202, body: { result } }
      : { status: 409, body: { result: "too-late", outcome: result } };
  } catch (e) {
    if (e instanceof FlowNotFoundError || (e as Error).name.includes("NotActive") || (e as Error).name.includes("Closing")) {
      // Run already closed: the final outcome stands.
      return { status: 409, body: { result: "too-late", ...(await readState(n)) } };
    }
    throw e;
  }
}

const server = http.createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const parts = (req.url ?? "").split("?")[0].split("/").filter(Boolean);
    if (parts[0] !== "purchase-orders") return send(404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const n = String(body.purchaseOrderNumber ?? "");
      if (!n) return send(400, { error: "purchaseOrderNumber required" });
      try {
        await client.startFlow(flow, flowId(n),
          { purchaseOrderNumber: n, answerWindowMs: body.answerWindowMs },
          { idReusePolicy: IdReusePolicy.DISALLOW,
            attributes: [InitialPending()] });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(409, { error: "already exists" });
        throw e;
      }
      return send(201, await readState(n));
    }
    const n = parts[1];
    if (req.method === "GET" && parts.length === 2) return send(200, await readState(n));
    if (req.method === "POST" && parts.length === 3 && ["confirm", "decline", "cancel"].includes(parts[2])) {
      const r = await answer(n, parts[2] as "confirm" | "decline" | "cancel", String(body.note ?? ""));
      return send(r.status, r.body);
    }
    send(404, { error: "not found" });
  } catch (e) {
    if (e instanceof FlowNotFoundError) return send(404, { error: "unknown purchase order" });
    console.error(e);
    send(500, { error: String((e as Error).message) });
  }
});

import { InitialAttribute } from "@superdurable/dex";
function InitialPending() { return InitialAttribute.of(outcomeAttr, "pending"); }

server.listen(port, () => console.log(`controller on :${port}`));
async function stop() {
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
