import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  configFromEnv, InvalidRequestError, RegistrationPendingError, RoomApp, RoomConflictError,
  RoomNotFoundError, TryAgainError,
} from "./app.js";
import type { RoomChange } from "./model.js";

/**
 * Minimal controller: starts the Dex worker + client and exposes every user action over HTTP/JSON.
 *
 *  POST /rooms                                   register (manager)
 *  GET  /rooms/:hotel/:room                      read state
 *  GET  /rooms/:hotel/:room/watch?after=<ver>    front-desk: returns when version > after (or after ~25s, unchanged)
 *  POST /rooms/:hotel/:room/changes              generic change (RoomChange body)
 *  POST /rooms/:hotel/:room/check-in | check-out | clean | out-of-order | rate-class | notes   shortcuts
 * Optional header `Idempotency-Key` on change requests makes a repeated call apply once.
 */
async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new InvalidRequestError("body must be JSON"); }
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const SHORTCUTS: Record<string, (b: any) => RoomChange> = {
  "check-in": () => ({ status: "occupied" }),
  "check-out": () => ({ status: "needs_cleaning" }),
  "clean": (b) => ({ markCleaned: true, ...(b.cleanedAt ? { cleanedAt: b.cleanedAt } : {}) }),
  "out-of-order": () => ({ status: "out_of_order" }),
  "rate-class": (b) => ({ rateClass: b.rateClass }),
  "notes": (b) => (b.append ? { appendNote: b.append } : { setNotes: b.notes ?? "" }),
};

async function main(): Promise<void> {
  const app = await RoomApp.start(configFromEnv());
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== "rooms") return send(res, 404, { error: "not found" });

      if (parts.length === 1 && req.method === "POST") {
        const { room } = await app.registerRoom(await readJson(req));
        return send(res, 200, room);
      }
      const [, hotel, number, action] = parts;
      if (!hotel || !number) return send(res, 404, { error: "not found" });

      if (req.method === "GET" && !action) {
        const room = await app.getRoom(hotel, number);
        return room ? send(res, 200, room) : send(res, 404, { error: "no such room" });
      }
      if (req.method === "GET" && action === "watch") {
        const result = await app.watchRoom(hotel, number, Number(url.searchParams.get("after") ?? -1));
        return result ? send(res, 200, result) : send(res, 404, { error: "no such room" });
      }
      if (req.method === "POST" && action) {
        const body = await readJson(req);
        const change = action === "changes" ? (body as RoomChange) : SHORTCUTS[action]?.(body);
        if (!change) return send(res, 404, { error: "not found" });
        const key = req.headers["idempotency-key"];
        const outcome = await app.changeRoom(hotel, number, change, typeof key === "string" ? key : undefined);
        return outcome.ok ? send(res, 200, outcome) : send(res, 422, outcome);
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof InvalidRequestError) return send(res, 400, { error: e.message });
      if (e instanceof RoomNotFoundError) return send(res, 404, { error: e.message });
      if (e instanceof RoomConflictError) return send(res, 409, { error: e.message });
      if (e instanceof TryAgainError) return send(res, 409, { error: e.message, retry: true });
      if (e instanceof RegistrationPendingError) return send(res, 202, { error: e.message, retry: true });
      console.error(e);
      return send(res, 500, { error: "internal error" });
    }
  });
  const port = Number(process.env.PORT ?? 8080);
  server.listen(port, "127.0.0.1", () => console.log(`rooms controller listening on ${port} (pid ${process.pid})`));
  const shutdown = async () => { server.close(); await app.stop(); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => { console.error(e); process.exit(1); });
