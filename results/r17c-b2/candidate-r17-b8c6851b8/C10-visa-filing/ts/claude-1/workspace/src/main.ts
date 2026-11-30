import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { Services } from "./services.js";
import { VisaApplicationFlow } from "./visa-application-flow.js";
import { VisaController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const flow = new VisaApplicationFlow(new Services(servicesUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "visa-blob-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });
const controller = new VisaController(client, flow);

async function body(req: import("node:http").IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

// POST /applications {applicationNumber, traveler, documents}
// POST /applications/:n/pickup-slot {slot}
// GET  /applications/:n
// GET  /applications/:n/changes?phase=&checkStatus=&timeoutMs=   (long poll for live updates)
const server = createServer(async (req, res) => {
  const send = (code: number, value: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (req.method === "POST" && parts.length === 1 && parts[0] === "applications") {
      const b = await body(req);
      if (!b.applicationNumber || !b.traveler) return send(400, { error: "applicationNumber and traveler required" });
      const runId = await controller.startApplication({ applicationNumber: String(b.applicationNumber), traveler: String(b.traveler), documents: b.documents ?? [] });
      return send(202, { runId });
    }
    if (parts[0] === "applications" && parts.length >= 2) {
      const n = parts[1];
      if (req.method === "POST" && parts[2] === "pickup-slot") {
        const b = await body(req);
        const r = await controller.choosePickupSlot(n, String(b.slot));
        return send(r.accepted ? 200 : 409, r);
      }
      if (req.method === "GET" && parts.length === 2) return send(200, await controller.getState(n));
      if (req.method === "GET" && parts[2] === "changes") {
        const q = url.searchParams;
        return send(200, await controller.waitForChange(n, { phase: q.get("phase") ?? "", checkStatus: q.get("checkStatus") ?? "" }, Number(q.get("timeoutMs") ?? 25_000)));
      }
    }
    send(404, { error: "not found" });
  } catch (e: any) {
    const m = String(e?.message ?? e);
    send(/not.?found|closing|not active/i.test(m) ? 409 : 500, { error: m });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}, pid ${process.pid}`));

async function stop() {
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
