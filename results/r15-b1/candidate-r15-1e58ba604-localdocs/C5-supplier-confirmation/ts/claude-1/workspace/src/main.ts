import { createServer } from "node:http";
import { startDexApplication } from "./app.js";
import { HttpFulfilmentGateway } from "./fulfilment-gateway.js";
import { PurchaseOrders } from "./purchase-orders.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);

const app = await startDexApplication(serverAddress, new HttpFulfilmentGateway(servicesUrl), process.env.BLOB_CACHE_DIR);
const orders = new PurchaseOrders(app.client, app.flow);

async function readJson(req: import("node:http").IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "purchase-orders") return send(404, { error: "not found" });
    // POST /purchase-orders {poNumber}
    if (req.method === "POST" && parts.length === 1) {
      const body = await readJson(req);
      if (typeof body.poNumber !== "string" || !body.poNumber) return send(400, { error: "poNumber required" });
      const r = await orders.place(body.poNumber);
      return send(r === "started" ? 201 : 200, (await orders.get(body.poNumber)) ?? { poNumber: body.poNumber });
    }
    const po = parts[1];
    if (!po) return send(404, { error: "not found" });
    // GET /purchase-orders/:po
    if (req.method === "GET" && parts.length === 2) {
      const s = await orders.get(po);
      return s ? send(200, s) : send(404, { error: "unknown purchase order" });
    }
    if (req.method === "POST" && parts.length === 3) {
      const note = String((await readJson(req)).note ?? "");
      const action = parts[2];
      let r;
      if (action === "confirm") r = await orders.confirm(po, note);
      else if (action === "decline") r = await orders.decline(po, note);
      else if (action === "cancel") r = await orders.cancel(po, note);
      else if (action === "expire") { await orders.expireNow(po); return send(202, { ok: true }); }
      else return send(404, { error: "not found" });
      if (!r) return send(404, { error: "unknown purchase order" });
      return send(r.result.accepted ? 202 : 409, r.result);
    }
    send(404, { error: "not found" });
  } catch (error) {
    send(500, { error: error instanceof Error ? error.message : String(error) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller on ${port}`));

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    await app.stop();
    process.exit(0);
  });
}
