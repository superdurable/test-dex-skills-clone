import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDexApplication } from "./app.ts";
import { NotFound, ReminderController } from "./controller.ts";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const smsBaseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!smsBaseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const app = await startDexApplication(serverAddress, smsBaseUrl, process.env.BLOB_CACHE_DIR ?? await mkdtemp(join(tmpdir(), "reminders-")));
const controller = new ReminderController(app.client, app.flow);

// POST /prescriptions {prescriptionId, phoneNumber, firstReminderAt, messageText?}
// POST /prescriptions/:id/refill        POST /prescriptions/:id/stop        GET /prescriptions/:id
const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    let raw = ""; for await (const c of req) raw += c;
    if (req.method === "POST" && parts.length === 1 && parts[0] === "prescriptions") {
      const b = JSON.parse(raw || "{}");
      if (typeof b.prescriptionId !== "string" || typeof b.phoneNumber !== "string") return send(400, { error: "prescriptionId and phoneNumber required" });
      await controller.startReminders({ prescriptionId: b.prescriptionId, phoneNumber: b.phoneNumber, firstReminderAt: String(b.firstReminderAt ?? ""), messageText: b.messageText });
      return send(202, await controller.getState(b.prescriptionId));
    }
    if (parts[0] === "prescriptions" && parts.length >= 2) {
      const id = parts[1];
      if (req.method === "GET" && parts.length === 2) return send(200, await controller.getState(id));
      if (req.method === "POST" && parts[2] === "refill") return send(200, await controller.refill(id));
      if (req.method === "POST" && parts[2] === "stop") return send(200, await controller.replyStop(id));
    }
    send(404, { error: "not found" });
  } catch (e) {
    if (e instanceof NotFound) return send(404, { error: "unknown prescription" });
    send(500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller on :${port}`));
process.on("SIGTERM", async () => { server.close(); await app.stop(); process.exit(0); });
process.on("SIGINT", async () => { server.close(); await app.stop(); process.exit(0); });
