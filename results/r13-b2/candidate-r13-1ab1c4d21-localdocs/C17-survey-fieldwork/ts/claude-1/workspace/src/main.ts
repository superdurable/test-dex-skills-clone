// Minimal controller: HTTP API that starts studies/fieldwork, triggers every action, and reads state.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError } from "@superdurable/dex";
import { startDexApplication } from "./app.js";
import { fieldworkAttributes, startFieldwork, type FieldworkInput } from "./fieldwork-flow.js";
import { studyAttributes, type StudyInput } from "./study-flow.js";
import { panel } from "./panel.js";
import { FlowAlreadyStartedError } from "@superdurable/dex";

const app = await startDexApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const { client, fieldworkFlow, studyFlow } = app;

class HttpError extends Error { constructor(readonly code: number, message: string) { super(message); } }

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}
const notFound = (e: unknown) => e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError || e instanceof FlowClosingError;

async function fieldworkView(fw: string) {
  const [state, result, input] = await client.getAttributes(fw, fieldworkAttributes.stateAttribute,
    fieldworkAttributes.resultAttribute, fieldworkAttributes.inputAttribute);
  return { fieldworkNumber: fw, state: state ?? "unknown", result: result ?? null, input: input ?? null };
}

async function route(req: IncomingMessage, url: URL): Promise<[number, unknown]> {
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = req.method ?? "GET";
  // POST /studies  {studyNumber, questionnaire, kind, panels}
  if (method === "POST" && parts.length === 1 && parts[0] === "studies") {
    const b = (await readBody(req)) as StudyInput;
    if (!b.studyNumber || !b.questionnaire || (b.kind !== "full" && b.kind !== "quick") || !Array.isArray(b.panels)
      || b.panels.length < 2 || b.panels.length > 500 || new Set(b.panels).size !== b.panels.length) {
      throw new HttpError(400, "need studyNumber, questionnaire, kind full|quick, 2..500 distinct panels");
    }
    try {
      await client.startFlow(studyFlow, b.studyNumber, b, { requestId: `start-study:${b.studyNumber}`, ignoreAlreadyStarted: true });
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) throw new HttpError(409, "study already exists");
      throw e;
    }
    return [202, { studyNumber: b.studyNumber }];
  }
  if (method === "GET" && parts[0] === "studies" && parts.length >= 2) {
    const [status, report] = await client.getAttributes(parts[1], studyAttributes.statusAttribute, studyAttributes.reportAttribute)
      .catch((e) => { if (notFound(e)) throw new HttpError(404, "no such study"); throw e; });
    if (parts[2] === "report") return report ? [200, report] : [404, { error: "report not ready", status: status ?? "running" }];
    return [200, { studyNumber: parts[1], status: status ?? "running", report: report ?? null }];
  }
  // POST /fieldwork {fieldworkNumber, panelId, questionnaire, requestId?}: start/join/restart directly
  if (method === "POST" && parts.length === 1 && parts[0] === "fieldwork") {
    const b = await readBody(req) as FieldworkInput & { requestId?: string };
    if (!b.fieldworkNumber || !b.panelId || !b.questionnaire) throw new HttpError(400, "need fieldworkNumber, panelId, questionnaire");
    await startFieldwork(client, fieldworkFlow, b, b.requestId ?? randomUUID());
    return [202, { fieldworkNumber: b.fieldworkNumber }];
  }
  if (parts[0] === "fieldwork" && parts.length >= 2) {
    const fw = parts[1];
    if (method === "GET" && parts.length === 2) return [200, await fieldworkView(fw)];
    if (method === "POST" && parts[2] === "retry") {
      const view = await fieldworkView(fw);
      if (!view.input) throw new HttpError(404, "unknown fieldwork");
      await startFieldwork(client, fieldworkFlow, view.input, randomUUID()); // restarts only if the last run ended
      return [202, { fieldworkNumber: fw }];
    }
    if (method === "POST" && parts[2] === "stop") {
      try { await client.invokeRPC(fieldworkFlow.requestStop, fw); } catch (e) { if (!notFound(e)) throw e; }
      return [200, await panel.stop(fw)]; // also covers a stop before the start arrives
    }
  }
  throw new HttpError(404, "not found");
}

const server = createServer((req, res: ServerResponse) => {
  route(req, new URL(req.url ?? "/", "http://x")).then(([code, body]) => {
    res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  }, (e) => {
    const code = e instanceof HttpError ? e.code : 500;
    res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify({ error: String(e?.message ?? e) }));
  });
});
const port = Number(process.env.PORT ?? 8080);
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));
const shutdown = () => { server.close(); void app.stop().then(() => process.exit(0)); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
