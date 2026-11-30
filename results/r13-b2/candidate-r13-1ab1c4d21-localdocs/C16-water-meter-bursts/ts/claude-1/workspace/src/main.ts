import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { MeterController } from "./controller.js";
import { MeterReadingFlow } from "./meter-flow.js";
import { httpServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const flow = new MeterReadingFlow(httpServices(servicesUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "meter-blobs-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });
const controller = new MeterController(client, flow);

// POST /readings {meterId, sequence, volumeLiters}  -> 202 once accepted
// GET  /meters/:id/progress                         -> {done, pending, lastSequence, leaksSuspected}
const server = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === "POST" && req.url === "/readings") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = JSON.parse(Buffer.concat(chunks).toString());
      if (typeof r.meterId !== "string" || !r.meterId || !Number.isInteger(r.sequence) || typeof r.volumeLiters !== "number") {
        return send(400, { error: "meterId, integer sequence and numeric volumeLiters required" });
      }
      await controller.submitReading({ meterId: r.meterId, sequence: r.sequence, volumeLiters: r.volumeLiters });
      return send(202, { accepted: true });
    }
    const m = req.method === "GET" && /^\/meters\/([^/]+)\/progress$/.exec(req.url ?? "");
    if (m) {
      const p = await controller.getProgress(decodeURIComponent(m[1]));
      return p ? send(200, p) : send(404, { error: "unknown meter" });
    }
    send(404, { error: "not found" });
  } catch (e) {
    send(503, { error: String(e) }); // gateway resends
  }
});
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));

async function stop() {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
