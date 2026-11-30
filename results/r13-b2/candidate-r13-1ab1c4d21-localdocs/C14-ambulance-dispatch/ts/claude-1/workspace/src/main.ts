import { createServer } from "node:http";
import { IncidentController } from "./controller.js";

const controller = await IncidentController.start();
const port = Number(process.env.PORT ?? 3000);

const readBody = async (req: import("node:http").IncomingMessage) => {
  let s = ""; for await (const c of req) s += c; return s ? JSON.parse(s) : {};
};

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const m = url.pathname.match(/^\/incidents(?:\/([^/]+))?$/);
    if (req.method === "POST" && m && !m[1]) {
      const { incidentNumber, address } = await readBody(req);
      if (typeof incidentNumber !== "string" || typeof address !== "string" || !incidentNumber || !address) return send(400, { error: "incidentNumber and address required" });
      await controller.reportIncident(incidentNumber, address);
      return send(202, { incidentNumber });
    }
    if (req.method === "GET" && m?.[1]) return send(200, await controller.getIncident(decodeURIComponent(m[1])));
    send(404, { error: "not found" });
  } catch (e) { send(500, { error: String(e) }); }
});
server.listen(port, "127.0.0.1", () => console.log(`controller on http://127.0.0.1:${port}`));

const shutdown = async () => { server.close(); await controller.stop(); process.exit(0); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
