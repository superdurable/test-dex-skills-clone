import { createServer } from "node:http";
import {
  InvalidRequestError, RoomConflictError, RoomNotFoundError, TryAgainError, startRoomApplication,
} from "./controller.js";

// Minimal HTTP controller: JSON in, JSON out. No UI.
const controller = await startRoomApplication();
const port = Number(process.env.PORT ?? 8080);

async function body(request: import("node:http").IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

const server = createServer(async (request, response) => {
  const send = (code: number, value: unknown) => {
    response.writeHead(code, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
  };
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    // POST /rooms                       register
    // GET  /rooms/:hotel/:room          read
    // GET  /rooms/:hotel/:room/watch?after=N   long poll
    // POST /rooms/:hotel/:room/:action  update | check-in | check-out | mark-cleaned | needs-cleaning | out-of-order | rate-class | notes
    if (parts[0] !== "rooms") return send(404, { error: "not found" });
    if (request.method === "POST" && parts.length === 1) return send(200, await controller.registerRoom(await body(request)));
    const [, hotel, room, action] = parts;
    if (!hotel || !room) return send(404, { error: "not found" });
    if (request.method === "GET" && !action) {
      const found = await controller.getRoom(hotel, room);
      return found ? send(200, found) : send(404, { error: "room not registered" });
    }
    if (request.method === "GET" && action === "watch") {
      return send(200, await controller.watchRoom(hotel, room, Number(url.searchParams.get("after") ?? 0)));
    }
    if (request.method === "POST" && action) {
      const input = await body(request);
      const actions: Record<string, () => Promise<unknown>> = {
        update: () => controller.updateRoom(hotel, room, input),
        "check-in": () => controller.checkIn(hotel, room),
        "check-out": () => controller.checkOut(hotel, room),
        "mark-cleaned": () => controller.markCleaned(hotel, room),
        "needs-cleaning": () => controller.markNeedsCleaning(hotel, room),
        "out-of-order": () => controller.setOutOfOrder(hotel, room),
        "rate-class": () => controller.setRateClass(hotel, room, input.rateClass),
        notes: () => controller.setHousekeepingNotes(hotel, room, input.housekeepingNotes),
      };
      const run = actions[action];
      if (run) return send(200, await run());
    }
    return send(404, { error: "not found" });
  } catch (error) {
    if (error instanceof RoomConflictError) return send(409, { error: error.message });
    if (error instanceof RoomNotFoundError) return send(404, { error: error.message });
    if (error instanceof InvalidRequestError) return send(400, { error: error.message });
    if (error instanceof TryAgainError) return send(503, { error: error.message, tryAgain: true });
    console.error(error);
    return send(500, { error: "internal error" });
  }
});
server.listen(port, "127.0.0.1", () => console.log(`room controller on http://127.0.0.1:${port}`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await controller.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
