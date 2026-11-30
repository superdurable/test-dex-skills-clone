// Controller: HTTP API.
//   POST /transfers        {transferId?, source, destination, product, quantity, note?}  -> start a transfer
//   GET  /transfers/:id    -> {status: in_progress|completed|refused|failed, detail, stagesAttempted}
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { startApp } from "./app.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const app = await startApp(serverAddress);

const send = (res: import("node:http").ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body));
};
const readBody = async (req: import("node:http").IncomingMessage) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/transfers") {
      const b = await readBody(req);
      const str = (v: unknown) => typeof v === "string" && v.length > 0;
      if (!str(b.source) || !str(b.destination) || !str(b.product) || !Number.isInteger(b.quantity) || b.quantity <= 0 ||
          b.source === b.destination || (b.note !== undefined && typeof b.note !== "string") ||
          (b.transferId !== undefined && !str(b.transferId)))
        return send(res, 400, { error: "need source, destination (different), product, positive integer quantity; optional note, transferId" });
      const transferId: string = b.transferId ?? `transfer-${randomUUID()}`;
      await app.startTransfer({ transferId, source: b.source, destination: b.destination, product: b.product, quantity: b.quantity, note: b.note });
      return send(res, 202, { transferId, status: "in_progress" });
    }
    const m = /^\/transfers\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const s = await app.getStatus(decodeURIComponent(m[1]));
      return send(res, s.status === "unknown" ? 404 : 200, s);
    }
    send(res, 404, { error: "not found" });
  } catch (e) { send(res, 500, { error: String(e) }); }
});
server.listen(port, () => console.log(`controller listening on :${port}`));
const shutdown = async () => { server.close(); await app.stop(); process.exit(0); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
