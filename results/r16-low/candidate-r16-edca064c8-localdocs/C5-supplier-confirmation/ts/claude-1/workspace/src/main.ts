import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, Registry, Worker, openBlobCache, IdReusePolicy, InitialAttribute,
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowClosingError, RpcLockConflictError,
} from "@superdurable/dex";
import {
  PurchaseOrderFlow, outcome, outcomeNote, fulfilmentNumber, type FulfilmentGateway,
} from "./purchase-order-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const gateway: FulfilmentGateway = {
  async handOver(purchaseOrderNumber, signal) {
    const res = await fetch(`${servicesUrl}/fulfilment/purchase-orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purchase_order_number: purchaseOrderNumber }),
      signal,
    });
    const body = (await res.json().catch(() => ({}))) as { fulfilment_number?: string; error?: string };
    if (!res.ok || !body.fulfilment_number) throw new Error(`fulfilment failed: ${res.status} ${body.error ?? ""}`);
    return body.fulfilment_number;
  },
};

const flow = new PurchaseOrderFlow(gateway);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "po-blob-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

async function state(po: string) {
  const [o, note, ful] = await client.getAttributes(po, outcome, outcomeNote, fulfilmentNumber);
  if (o === undefined) return undefined;
  return { purchaseOrderNumber: po, outcome: o, note, fulfilmentNumber: ful };
}

async function answer(action: "confirmPurchaseOrder" | "declinePurchaseOrder" | "cancelPurchaseOrder", po: string, note: string) {
  for (let i = 0; i < 8; i++) {
    try {
      return { status: 200, body: { result: await client.invokeRPC(flow[action], po, { note }) } };
    } catch (e) {
      if (e instanceof RpcLockConflictError) { await new Promise((r) => setTimeout(r, 100 * (i + 1))); continue; }
      if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
        const s = await state(po);
        return s ? { status: 200, body: { result: s.outcome } } : { status: 404, body: { error: "unknown purchase order" } };
      }
      throw e;
    }
  }
  return { status: 503, body: { error: "busy, retry" } };
}

const server = http.createServer(async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const json = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || "{}") : {};
    const parts = (req.url ?? "").split("?")[0].split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "purchase-orders") return send(404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const po = String(json.purchaseOrderNumber ?? "");
      if (!po) return send(400, { error: "purchaseOrderNumber required" });
      try {
        await client.startFlow(flow, po, { purchaseOrderNumber: po }, {
          requestId: `start-${po}`, ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(outcome, "pending")],
        });
      } catch (e) { if (!(e instanceof FlowAlreadyStartedError)) throw e; }
      return send(201, await state(po));
    }
    const po = parts[1];
    if (req.method === "GET" && parts.length === 2) {
      const s = await state(po);
      return s ? send(200, s) : send(404, { error: "unknown purchase order" });
    }
    const note = typeof json.note === "string" ? json.note : "";
    const actions: Record<string, "confirmPurchaseOrder" | "declinePurchaseOrder" | "cancelPurchaseOrder"> =
      { confirm: "confirmPurchaseOrder", decline: "declinePurchaseOrder", cancel: "cancelPurchaseOrder" };
    if (req.method === "POST" && parts.length === 3 && actions[parts[2]]) {
      const r = await answer(actions[parts[2]], po, note);
      return send(r.status, r.body);
    }
    send(404, { error: "not found" });
  } catch (e) { send(500, { error: String(e) }); }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

async function shutdown() {
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
