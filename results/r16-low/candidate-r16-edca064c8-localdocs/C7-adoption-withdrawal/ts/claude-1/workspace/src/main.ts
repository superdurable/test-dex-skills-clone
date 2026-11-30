import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { startApplication } from "./app.js";
import type { Controller } from "./controller.js";

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function route(c: Controller, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method ?? "GET";
  const [kind, id, action] = parts;

  if (kind === "applications") {
    if (method === "POST" && !id) {
      const b = await readBody(req);
      for (const k of ["applicationNumber", "applicant", "animal"]) {
        if (typeof b[k] !== "string" || !b[k]) return send(res, 400, { error: `${k} is required` });
      }
      const r = await c.startApplication({ applicationNumber: b.applicationNumber, applicant: b.applicant, animal: b.animal, visitNumber: b.visitNumber });
      return send(res, r.started ? 201 : 200, { ...r, application: await c.getApplication(b.applicationNumber) });
    }
    if (id && method === "GET" && !action) {
      const s = await c.getApplication(id);
      return s ? send(res, 200, s) : send(res, 404, { error: "not found" });
    }
    if (id && method === "POST" && action === "decision") {
      const b = await readBody(req);
      if (b.decision !== "approve" && b.decision !== "decline") return send(res, 400, { error: "decision must be approve or decline" });
      return send(res, 200, { result: await c.decide(id, b.decision) });
    }
    if (id && method === "POST" && action === "withdrawal") {
      const b = await readBody(req);
      return send(res, 200, { result: await c.withdraw(id, typeof b.reason === "string" ? b.reason : undefined) });
    }
  }

  if (kind === "visits") {
    if (id && method === "POST" && !action) {
      const b = await readBody(req);
      return send(res, 200, await c.startVisit(id, { applicationNumber: b.applicationNumber, applicant: b.applicant, animal: b.animal }));
    }
    if (id && method === "GET" && !action) {
      const v = await c.getVisit(id);
      return v ? send(res, 200, v) : send(res, 404, { error: "not found" });
    }
    if (id && method === "POST" && action === "retry") return send(res, 200, await c.retryVisit(id));
    if (id && method === "POST" && action === "stop") return send(res, 200, { result: await c.stopVisit(id) });
  }
  send(res, 404, { error: "no such route" });
}

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);
const { controller, stop } = await startApplication(serverAddress);
const server = createServer((req, res) => {
  route(controller, req, res).catch((error: unknown) => {
    console.error(error);
    send(res, 500, { error: error instanceof Error ? error.message : String(error) });
  });
});
server.listen(port, () => console.log(`controller listening on ${port}`));
let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    server.close();
    stop().finally(() => process.exit(0));
  });
}
