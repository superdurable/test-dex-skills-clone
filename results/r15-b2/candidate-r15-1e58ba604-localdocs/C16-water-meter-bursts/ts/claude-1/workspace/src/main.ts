import { createServer } from "node:http";
import { startApplication } from "./app.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);

const app = await startApplication(serverAddress, servicesUrl);

const http = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/readings") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const b = JSON.parse(raw);
      if (typeof b.meterId !== "string" || !b.meterId || !Number.isInteger(b.sequence) || typeof b.volumeLiters !== "number") {
        return send(400, { error: "meterId, sequence (integer), volumeLiters required" });
      }
      const outcome = await app.controller.submitReading({ meterId: b.meterId, sequence: b.sequence, volumeLiters: b.volumeLiters });
      return send(outcome === "accepted" ? 202 : 503, { outcome });
    }
    const m = /^\/meters\/([^/]+)\/progress$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const progress = await app.controller.getProgress(decodeURIComponent(m[1]!));
      return progress ? send(200, progress) : send(404, { error: "no readings seen for this meter" });
    }
    send(404, { error: "not found" });
  } catch (error) {
    send(500, { error: String(error) });
  }
});
http.listen(port, () => console.log(`controller listening on :${port}`));

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    if (stopping) return;
    stopping = true;
    http.close();
    await app.stop();
    process.exit(0);
  });
}
