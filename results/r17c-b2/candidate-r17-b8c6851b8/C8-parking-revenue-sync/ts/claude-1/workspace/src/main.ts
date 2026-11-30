import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ParkingSyncFlow, agreementState, type AgreementState } from "./flow.js";
import { httpServices } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 8080);

const flow = new ParkingSyncFlow(httpServices(servicesUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "parking-sync-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (agreementId: string) => agreementId;

async function readState(agreementId: string) {
  const [s] = await client.getAttributes(flowId(agreementId), agreementState);
  if (!s) return undefined;
  const st: AgreementState = s;
  return {
    agreementId: st.agreementId,
    totalExports: st.totalExports,
    exportsDone: st.booked,
    exportsSkipped: st.skipped,
    exportsStarted: st.nextExport - 1,
    nextExportDue: st.nextExport <= st.totalExports ? new Date(st.nextDueMs).toISOString() : null,
    failedAwaitingDecision: st.failed,
    finished: st.finished,
  };
}

const server = http.createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean);
    let body: any = {};
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString());
    }
    // POST /agreements {agreementId, totalExports}
    if (req.method === "POST" && parts.length === 1 && parts[0] === "agreements") {
      const { agreementId, totalExports } = body;
      if (typeof agreementId !== "string" || !Number.isInteger(totalExports) || totalExports < 1) return send(400, { error: "agreementId and positive integer totalExports required" });
      await client.startFlow(flow, flowId(agreementId), { agreementId, totalExports }, { requestId: `start-${agreementId}`, ignoreAlreadyStarted: true });
      return send(201, { agreementId });
    }
    if (parts[0] === "agreements" && parts[1]) {
      const id = parts[1];
      if (req.method === "GET" && parts.length === 2) {
        const st = await readState(id);
        return st ? send(200, st) : send(404, { error: "unknown agreement" });
      }
      if (req.method === "POST" && parts[2] === "export-now") return send(200, await client.invokeRPC(flow.controlNextExport, flowId(id), { action: "now" }));
      if (req.method === "POST" && parts[2] === "skip-next") return send(200, await client.invokeRPC(flow.controlNextExport, flowId(id), { action: "skip" }));
      if (req.method === "POST" && parts[2] === "failed-exports" && parts[3] && (parts[4] === "retry" || parts[4] === "skip")) {
        return send(200, await client.invokeRPC(flow.decideFailedExport, flowId(id), { exportNumber: Number(parts[3]), action: parts[4] }));
      }
    }
    send(404, { error: "not found" });
  } catch (e) {
    const m = String((e as Error).message ?? e);
    send(m.includes("lock conflict") ? 409 : 500, { error: m, retry: m.includes("lock conflict") });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

async function stop() {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
