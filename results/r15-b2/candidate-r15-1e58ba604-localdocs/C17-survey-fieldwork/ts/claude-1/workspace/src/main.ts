import { createServer } from "node:http";
import { FlowNotFoundError } from "@superdurable/dex";
import { startApplication } from "./app.js";
import type { StudyInput } from "./types.js";

class BadRequest extends Error {}

function validateStudy(b: any): StudyInput {
  if (!b || typeof b.studyNumber !== "string" || !b.studyNumber) throw new BadRequest("studyNumber required");
  if (typeof b.questionnaire !== "string") throw new BadRequest("questionnaire required");
  if (b.kind !== "full" && b.kind !== "quick") throw new BadRequest("kind must be full or quick");
  if (!Array.isArray(b.panels) || b.panels.length < 2 || b.panels.length > 500) throw new BadRequest("panels must have 2..500 entries");
  if (b.panels.some((p: unknown) => typeof p !== "string" || !p) || new Set(b.panels).size !== b.panels.length) throw new BadRequest("panels must be unique non-empty strings");
  return { studyNumber: b.studyNumber, questionnaire: b.questionnaire, kind: b.kind, panels: b.panels };
}

const app = await startApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : {};
    const path = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;
    // POST /studies            start a study
    if (m === "POST" && path.length === 1 && path[0] === "studies") return send(202, await app.startStudy(validateStudy(body)));
    // GET /studies/:n          state;  GET /studies/:n/report   report (409 until closed)
    if (m === "GET" && path[0] === "studies" && path.length === 2) return send(200, await app.getStudy(path[1]!));
    if (m === "GET" && path[0] === "studies" && path[2] === "report") {
      const report = await app.getReport(path[1]!);
      return report ? send(200, report) : send(409, { error: "study not closed yet" });
    }
    // POST /fieldwork          start fieldwork directly
    if (m === "POST" && path.length === 1 && path[0] === "fieldwork") {
      if (!body.fieldworkNumber || !body.panelId || typeof body.questionnaire !== "string") throw new BadRequest("fieldworkNumber, panelId, questionnaire required");
      const { fieldworkNumber, panelId, questionnaire } = body;
      return send(202, { runId: await app.startFieldwork({ fieldworkNumber, panelId, questionnaire }, body.requestId) });
    }
    if (path[0] === "fieldwork" && path.length >= 2) {
      const n = path[1]!;
      if (m === "GET" && path.length === 2) return send(200, await app.getFieldwork(n));
      if (m === "POST" && path[2] === "stop") return send(200, { result: await app.stopFieldwork(n) });
      if (m === "POST" && path[2] === "retry") return send(202, { runId: await app.retryFieldwork(n) });
    }
    send(404, { error: "not found" });
  } catch (e) {
    if (e instanceof BadRequest || e instanceof SyntaxError) return send(400, { error: (e as Error).message });
    if (e instanceof FlowNotFoundError) return send(404, { error: "not found" });
    send(500, { error: (e as Error).message });
  }
});
const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`controller listening on ${port}`));
const shutdown = () => { server.close(); void app.stop().finally(() => process.exit(0)); };
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
