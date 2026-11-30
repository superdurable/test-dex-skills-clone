import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, Registry, Worker, openBlobCache, IdReusePolicy,
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError,
} from "@superdurable/dex";
import {
  PurchaseOrderFlow, outcomeAttr, outcomeNoteAttr, cancelReasonAttr, fulfilmentNumberAttr, fulfilmentStatusAttr,
  type AnswerResult,
} from "./purchase-order-flow.js";

/*
 * Minimal controller (HTTP/JSON):
 *   POST /purchase-orders                    {"purchaseOrderNumber": "PO-1"}   start (idempotent per number)
 *   POST /purchase-orders/:po/confirm        {"note": "..."}                  supplier confirms
 *   POST /purchase-orders/:po/decline        {"note": "..."}                  supplier declines
 *   POST /purchase-orders/:po/cancel         {"note": "..."}                  buyer cancels
 *   GET  /purchase-orders/:po                state: outcome awaiting|confirmed|declined|cancelled, ...
 */
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const flow = new PurchaseOrderFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? mkdtempSync(join(tmpdir(), "po-cache-")),
  maxBytes: 256 << 20,
});
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

async function readState(po: string) {
  const [outcome, note, reason, ful, fulStatus] = await client.getAttributes(
    po, outcomeAttr, outcomeNoteAttr, cancelReasonAttr, fulfilmentNumberAttr, fulfilmentStatusAttr);
  const info = await client.describeFlow(po);
  return {
    purchaseOrderNumber: po,
    outcome: outcome ?? "awaiting",
    note: note ?? null,
    cancelReason: reason ?? null,
    fulfilmentNumber: ful ?? null,
    fulfilmentStatus: fulStatus ?? null,
    flowStatus: String(info.status),
  };
}

async function answer(po: string, kind: "confirm" | "decline" | "cancel", note: string) {
  const method = kind === "confirm" ? flow.confirmPurchaseOrder : kind === "decline" ? flow.declinePurchaseOrder : flow.cancelPurchaseOrder;
  for (let attempt = 0; ; attempt++) {
    try {
      const r: AnswerResult = await client.invokeRPC(method, po, note);
      return { accepted: r.accepted, ...(await readState(po)) };
    } catch (e) {
      // The run is already closed (or closing): the outcome is final and the answer is too late.
      if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
        return { accepted: false, ...(await readState(po)) };
      }
      if (attempt >= 5 || !(e instanceof Error) || e.constructor.name !== "RpcLockConflictError") throw e;
    }
  }
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "purchase-orders") return send(res, 404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const po = String(body.purchaseOrderNumber ?? "");
      if (!po) return send(res, 400, { error: "purchaseOrderNumber required" });
      try {
        await client.startFlow(flow, po, { purchaseOrderNumber: po }, {
          requestId: `start-${po}`, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        });
      } catch (e) {
        if (!(e instanceof FlowAlreadyStartedError)) throw e;
      }
      return send(res, 200, await readState(po));
    }
    const po = parts[1];
    if (!po) return send(res, 404, { error: "not found" });
    if (req.method === "GET" && parts.length === 2) return send(res, 200, await readState(po));
    if (req.method === "POST" && parts.length === 3 && ["confirm", "decline", "cancel"].includes(parts[2])) {
      return send(res, 200, await answer(po, parts[2] as "confirm", String(body.note ?? "")));
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError) return send(res, 404, { error: "purchase order not found" });
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));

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
