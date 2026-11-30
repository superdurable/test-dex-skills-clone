import { createServer } from "node:http";
import {
  startApplication, RoomBusyError, RoomConflictError, RoomNotFoundError, InvalidRequestError,
} from "./app.js";

/**
 * Minimal HTTP controller.
 *   POST /rooms                          register   {hotelCode, roomNumber, rateClass, status?, housekeepingNotes?, lastCleanedAt?}
 *   GET  /rooms/:hotel/:room             read state
 *   PATCH /rooms/:hotel/:room            change     {status?, rateClass?, housekeepingNotes?, lastCleanedAt?}  (header x-request-id optional)
 *   GET  /rooms/:hotel/:room/watch       server-sent events, state now and after each change
 */
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const { app, stop } = await startApplication(serverAddress);

const send = (res: import("node:http").ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const readBody = async (req: import("node:http").IncomingMessage): Promise<any> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString() || "{}";
  try { return JSON.parse(text); } catch { throw new InvalidRequestError("body must be JSON"); }
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "rooms") return send(res, 404, { error: "not found" });
    if (parts.length === 1 && req.method === "POST") return send(res, 200, await app.registerRoom(await readBody(req)));
    if (parts.length >= 3) {
      const [, hotel, room, action] = parts;
      if (!action && req.method === "GET") return send(res, 200, await app.getRoom(hotel, room));
      if (!action && req.method === "PATCH") {
        const id = req.headers["x-request-id"];
        return send(res, 200, await app.changeRoom(hotel, room, await readBody(req), typeof id === "string" ? id : undefined));
      }
      if (action === "watch" && req.method === "GET") {
        const abort = new AbortController();
        res.on("close", () => abort.abort());
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        try {
          for await (const view of app.watchRoom(hotel, room, abort.signal)) res.write(`data: ${JSON.stringify(view)}\n\n`);
        } finally { res.end(); }
        return;
      }
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e instanceof InvalidRequestError) return send(res, 400, { error: e.message });
    if (e instanceof RoomNotFoundError) return send(res, 404, { error: e.message });
    if (e instanceof RoomConflictError) return send(res, 409, { error: e.message });
    if (e instanceof RoomBusyError) return send(res, 409, { error: e.message, retry: true });
    console.error(e);
    send(res, 500, { error: String((e as Error)?.message ?? e) });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { server.close(); void stop().then(() => process.exit(0)); });
}
