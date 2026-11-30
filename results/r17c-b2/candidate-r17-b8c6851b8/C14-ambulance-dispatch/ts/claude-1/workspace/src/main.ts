import { createServer } from "node:http";
import { startApplication } from "./app.js";

const app = await startApplication();
const port = Number(process.env.PORT ?? 3000);

const send = (res: import("node:http").ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};

// POST /incidents {incidentNumber, address}   GET /incidents/:incidentNumber
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/incidents") {
      let raw = "";
      for await (const c of req) raw += c;
      const { incidentNumber, address } = JSON.parse(raw);
      if (!incidentNumber || !address) return send(res, 400, { error: "incidentNumber and address required" });
      return send(res, 202, await app.controller.reportIncident({ incidentNumber, address }));
    }
    const m = /^\/incidents\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && m) return send(res, 200, await app.controller.getState(decodeURIComponent(m[1])));
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller on :${port}`));

const shutdown = async () => { server.close(); await app.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
