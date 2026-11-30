// Minimal HTTP controller: starts studies and fieldwork, triggers every user action, reads state.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy } from "@superdurable/dex";
import { startDexApplication } from "./app.js";
import { fieldworkDetails, fieldworkOutcome } from "./fieldwork-flow.js";
import { readFieldwork, requestStop, startOrJoinFieldwork } from "./fieldwork-start.js";
import { studyRecord, type StudyInput } from "./study-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

async function readJson(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new HttpError(400, `${name} is required`);
  return value;
}

const app = await startDexApplication(serverAddress);
const { client, studyFlow, fieldworkFlow } = app;

function validateStudy(body: any): StudyInput {
  const panels = body.panels;
  if (!Array.isArray(panels) || panels.some((p) => typeof p !== "string" || p === "")) {
    throw new HttpError(400, "panels must be a list of panel ids");
  }
  if (panels.length < 2 || panels.length > 500) throw new HttpError(400, "a study has 2 to 500 panels");
  if (new Set(panels).size !== panels.length) throw new HttpError(400, "panel ids must be unique");
  if (body.kind !== "full" && body.kind !== "quick") throw new HttpError(400, "kind must be full or quick");
  return {
    studyNumber: nonEmpty(body.studyNumber, "studyNumber"),
    questionnaire: nonEmpty(body.questionnaire, "questionnaire"),
    kind: body.kind,
    panels,
  };
}

async function route(method: string, path: string, request: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);

  // POST /studies  {studyNumber, questionnaire, kind, panels}
  if (method === "POST" && parts.length === 1 && parts[0] === "studies") {
    const input = validateStudy(await readJson(request));
    try {
      const runId = await client.startFlow(studyFlow, input.studyNumber, input, {
        requestId: `study-start:${input.studyNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { status: 202, body: { studyNumber: input.studyNumber, runId } };
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new HttpError(409, "study number already used");
      throw error;
    }
  }
  // GET /studies/:n  -> state (status + per-panel progress, report when closed)
  if (method === "GET" && parts[0] === "studies" && parts.length === 2) {
    try {
      const [record] = await client.getAttributes(parts[1]!, studyRecord);
      const info = await client.describeFlow(parts[1]!);
      return { status: 200, body: { flowStatus: info.status, record: record ?? { status: "admitting" } } };
    } catch (error) {
      if (error instanceof FlowNotFoundError) throw new HttpError(404, "no such study");
      throw error;
    }
  }
  // GET /studies/:n/report -> the report, once the study has closed
  if (method === "GET" && parts[0] === "studies" && parts.length === 3 && parts[2] === "report") {
    try {
      const [record] = await client.getAttributes(parts[1]!, studyRecord);
      if (!record?.report) throw new HttpError(409, "study has not closed yet");
      return { status: 200, body: record.report };
    } catch (error) {
      if (error instanceof FlowNotFoundError) throw new HttpError(404, "no such study");
      throw error;
    }
  }
  // POST /fieldwork {fieldworkNumber, panelId, questionnaire, requestId?}  start (or retry after it ended)
  if (method === "POST" && parts.length === 1 && parts[0] === "fieldwork") {
    const body = await readJson(request);
    const fieldworkNumber = nonEmpty(body.fieldworkNumber, "fieldworkNumber");
    const result = await startOrJoinFieldwork(
      client,
      fieldworkFlow,
      { fieldworkNumber, panelId: nonEmpty(body.panelId, "panelId"), questionnaire: nonEmpty(body.questionnaire, "questionnaire") },
      typeof body.requestId === "string" && body.requestId ? body.requestId : `direct:${randomUUID()}`,
    );
    return result.admitted ? { status: 202, body: result } : { status: 409, body: result };
  }
  // GET /fieldwork/:n
  if (method === "GET" && parts[0] === "fieldwork" && parts.length === 2) {
    const view = await readFieldwork(client, parts[1]!);
    if (!view) throw new HttpError(404, "no such fieldwork");
    const [details] = await client.getAttributes(parts[1]!, fieldworkDetails);
    return { status: 200, body: { fieldworkNumber: parts[1], details, ...view } };
  }
  // POST /fieldwork/:n/stop
  if (method === "POST" && parts[0] === "fieldwork" && parts.length === 3 && parts[2] === "stop") {
    const requested = await requestStop(client, fieldworkFlow, parts[1]!, "stopped by request");
    return { status: 202, body: { fieldworkNumber: parts[1], stopRequested: requested, alreadyEnded: !requested } };
  }
  throw new HttpError(404, "not found");
}

const server = createServer((request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  route(request.method ?? "GET", url.pathname, request)
    .then(({ status, body }) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    })
    .catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: (error as Error).message }));
    });
});
server.listen(port, () => console.log(`controller listening on ${port}`));

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await app.stop();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
void fieldworkOutcome;
