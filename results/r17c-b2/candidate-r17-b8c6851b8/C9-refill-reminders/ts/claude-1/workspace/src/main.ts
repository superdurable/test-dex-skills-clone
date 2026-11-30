import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, Registry, Worker, openBlobCache, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, FlowAlreadyStartedError,
} from "@superdurable/dex";
import {
  PrescriptionReminderFlow, endReason, sentCount, skippedCount, timeUnreadable, enteredTime, nextDueMs, lastMessageId,
} from "./flow.js";
import { createSmsSender } from "./sms.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const smsUrl = process.env.DEX_TEST_SERVICES_URL;
if (!smsUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const flow = new PrescriptionReminderFlow(createSmsSender(smsUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "reminders-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (prescriptionId: string) => prescriptionId;

async function getState(prescriptionId: string) {
  let info;
  try { info = await client.describeFlow(flowId(prescriptionId)); } catch (e) {
    if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError) return undefined;
    throw e;
  }
  const [reason, sent, skipped, unreadable, entered, due, lastId] = await client.getAttributes(
    flowId(prescriptionId), endReason, sentCount, skippedCount, timeUnreadable, enteredTime, nextDueMs, lastMessageId);
  const ended = reason === "refilled" || reason === "stop" ? reason : undefined;
  return {
    prescriptionId,
    flowStatus: info.status,
    status: ended ? "ended" : "active",
    endedBy: ended === "refilled" ? "refill" : ended === "stop" ? "patient STOP reply" : null,
    remindersSent: sent ?? 0,
    remindersSkippedAfterGatewayFailure: skipped ?? 0,
    chosenTimeUnreadable: unreadable ?? false,
    enteredTime: entered,
    nextReminderAt: ended ? null : due === undefined ? null : new Date(due).toISOString(),
    lastMessageId: lastId ?? null,
  };
}

async function endReminders(prescriptionId: string, reason: "refilled" | "stop") {
  try {
    await client.invokeRPC(flow.endReminders, flowId(prescriptionId), reason);
  } catch (e) {
    // Flow already closed (ended earlier): state read below reports who ended it.
    if (!(e instanceof FlowNotActiveOrNotFoundError) && !(e instanceof FlowNotFoundError) && !(e instanceof FlowClosingError)) throw e;
  }
  return getState(prescriptionId);
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "prescriptions") return send(404, { error: "not found" });
    if (req.method === "POST" && parts.length === 1) {
      const b = await readJson(req);
      if (typeof b.prescriptionId !== "string" || !b.prescriptionId || typeof b.phoneNumber !== "string" || typeof b.firstReminder !== "string") {
        return send(400, { error: "prescriptionId, phoneNumber, firstReminder (strings) required" });
      }
      try {
        await client.startFlow(flow, flowId(b.prescriptionId),
          { prescriptionId: b.prescriptionId, phoneNumber: b.phoneNumber, firstReminder: b.firstReminder },
          { requestId: `start-${b.prescriptionId}`, ignoreAlreadyStarted: true });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(409, { error: "prescription already exists" });
        throw e;
      }
      return send(202, { prescriptionId: b.prescriptionId });
    }
    if (parts.length >= 2) {
      const id = parts[1];
      if (req.method === "GET" && parts.length === 2) {
        const s = await getState(id);
        return s ? send(200, s) : send(404, { error: "unknown prescription" });
      }
      if (req.method === "POST" && parts.length === 3 && (parts[2] === "refill" || parts[2] === "stop")) {
        if (!(await getState(id))) return send(404, { error: "unknown prescription" });
        return send(200, await endReminders(id, parts[2] === "refill" ? "refilled" : "stop"));
      }
    }
    send(404, { error: "not found" });
  } catch (e) {
    send(500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

async function shutdown() {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
