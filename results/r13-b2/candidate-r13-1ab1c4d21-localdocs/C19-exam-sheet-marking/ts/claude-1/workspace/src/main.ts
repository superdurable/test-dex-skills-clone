import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, InitialAttribute, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { SheetGradingFlow } from "./grading-flow.js";
import { MarkingSessionFlow } from "./session-flow.js";
import {
  MAX_WAITING, acceptedSheets, gradingNumber, initialSessionState, gradingScore, sessionState,
  type AdmitResult, type Sheet,
} from "./model.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const scoringUrl = process.env.DEX_TEST_SERVICES_URL;
if (!scoringUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 8080);

let client!: Client;
const gradingFlow = new SheetGradingFlow(scoringUrl);
const sessionFlow = new MarkingSessionFlow(() => gradingFlow, () => client);
const registry = new Registry([sessionFlow, gradingFlow]);
const cacheDirectory = mkdtempSync(join(tmpdir(), "marking-cache-"));
const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
client = new Client(registry, blobCache, { serverAddress });

const ID = /^[A-Za-z0-9_.-]{1,100}$/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class HttpError extends Error {
  public constructor(public readonly status: number, message: string, public readonly extra: object = {}) {
    super(message);
  }
}

function parseSheet(value: unknown): Sheet {
  const sheet = value as Partial<Sheet> | null;
  if (!sheet || typeof sheet.sheetId !== "string" || !ID.test(sheet.sheetId)
    || typeof sheet.candidateNumber !== "string" || sheet.candidateNumber === "") {
    throw new HttpError(400, "each sheet needs a sheetId ([A-Za-z0-9_.-]) and a candidateNumber");
  }
  return { sheetId: sheet.sheetId, candidateNumber: sheet.candidateNumber };
}

/** Serializes this process's admissions per session so they do not fight over the session lock. */
const admissionTails = new Map<string, Promise<unknown>>();
function serialized<T>(session: string, work: () => Promise<T>): Promise<T> {
  const previous = admissionTails.get(session) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.catch(() => undefined);
  admissionTails.set(session, tail);
  void tail.then(() => { if (admissionTails.get(session) === tail) admissionTails.delete(session); });
  return run;
}

async function sessionExists(session: string): Promise<boolean> {
  try {
    await client.describeFlow(session);
    return true;
  } catch (error) {
    if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return false;
    throw error;
  }
}

async function admit(session: string, sheet: Sheet): Promise<AdmitResult["outcome"]> {
  const requestId = randomUUID(); // stays the same across this call's retries
  const deadline = Date.now() + 20_000;
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await client.invokeRPCWithOptions(sessionFlow.acceptSheet, session, sheet, {
        requestId,
        loadAttributeMapInstances: [acceptedSheets.load(sheet.sheetId)],
      });
      return result.outcome;
    } catch (error) {
      if (error instanceof FlowClosingError) return "ended";
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
        if (!(await sessionExists(session))) throw new HttpError(404, `no session ${session}`);
        return "ended";
      }
      if (error instanceof RpcLockConflictError && Date.now() < deadline) {
        await sleep(Math.min(50 * 2 ** Math.min(attempt, 4), 500) + Math.random() * 50);
        continue;
      }
      if (error instanceof RpcLockConflictError) throw new HttpError(503, "session busy, send again shortly");
      throw error;
    }
  }
}

async function readCounts(session: string) {
  if (!(await sessionExists(session))) throw new HttpError(404, `no session ${session}`);
  const [state] = await client.getAttributes(session, sessionState);
  const info = await client.describeFlow(session);
  return {
    sessionNumber: session,
    status: state?.ended ? "ended" : "open",
    graded: state?.graded ?? 0,
    beingGraded: state?.inProgress ?? 0,
    waiting: state?.waiting ?? 0,
    gradingFailed: state?.failed ?? 0,
    waitingLimit: MAX_WAITING,
    flowStatus: info.status,
  };
}

async function body(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

const STATUS_FOR: Record<AdmitResult["outcome"], number> = { accepted: 202, duplicate: 200, full: 429, ended: 410 };
const MESSAGE_FOR: Record<AdmitResult["outcome"], string> = {
  accepted: "sheet accepted",
  duplicate: "sheet was already accepted",
  full: "session is full, send this sheet again later",
  ended: "session has ended, sheet refused",
};

async function route(request: IncomingMessage, response: ServerResponse): Promise<{ status: number; json: unknown; headers?: Record<string, string> }> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = request.method ?? "GET";

  // POST /sessions {sessionNumber, sheets:[...]}: start a session with its first batch.
  if (method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    const input = await body(request);
    if (typeof input.sessionNumber !== "string" || !ID.test(input.sessionNumber)) throw new HttpError(400, "sessionNumber required ([A-Za-z0-9_.-])");
    if (!Array.isArray(input.sheets) || input.sheets.length === 0) throw new HttpError(400, "the first batch needs at least one sheet");
    if (input.sheets.length > MAX_WAITING) throw new HttpError(400, `the first batch may hold at most ${MAX_WAITING} sheets`);
    const distinct = new Map<string, Sheet>();
    for (const sheet of input.sheets.map(parseSheet)) if (!distinct.has(sheet.sheetId)) distinct.set(sheet.sheetId, sheet);
    const sheets = [...distinct.values()];
    try {
      await client.startFlow(sessionFlow, input.sessionNumber, { sessionNumber: input.sessionNumber, sheets }, {
        requestId: input.requestId ?? randomUUID(),
        ignoreAlreadyStarted: typeof input.requestId === "string",
        attributes: [
          InitialAttribute.of(sessionState, initialSessionState(sheets.length)),
          ...sheets.map((sheet) => InitialAttribute.mapValue(acceptedSheets, sheet.sheetId, { candidateNumber: sheet.candidateNumber })),
        ],
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) throw new HttpError(409, `session ${input.sessionNumber} already exists`);
      throw error;
    }
    return { status: 201, json: { sessionNumber: input.sessionNumber, sheets: sheets.length } };
  }

  // POST /sessions/:session/sheets: one sheet {sheetId, candidateNumber} or {sheets:[...]}.
  if (method === "POST" && parts.length === 3 && parts[0] === "sessions" && parts[2] === "sheets") {
    const session = parts[1]!;
    const input = await body(request);
    if (Array.isArray(input.sheets)) {
      const sheets = input.sheets.map(parseSheet);
      const results = [];
      for (const sheet of sheets) {
        const outcome = await serialized(session, () => admit(session, sheet));
        results.push({ sheetId: sheet.sheetId, outcome, message: MESSAGE_FOR[outcome] });
      }
      return { status: 200, json: { results } };
    }
    const sheet = parseSheet(input);
    const outcome = await serialized(session, () => admit(session, sheet));
    return {
      status: STATUS_FOR[outcome],
      json: { sheetId: sheet.sheetId, outcome, message: MESSAGE_FOR[outcome] },
      headers: outcome === "full" ? { "retry-after": "30" } : undefined,
    };
  }

  // GET /sessions/:session: graded, being graded and waiting counts.
  if (method === "GET" && parts.length === 2 && parts[0] === "sessions") {
    return { status: 200, json: await readCounts(parts[1]!) };
  }

  // GET /sessions/:session/sheets/:sheetId: the sheet's grading number and state.
  if (method === "GET" && parts.length === 4 && parts[0] === "sessions" && parts[2] === "sheets") {
    return { status: 200, json: await readGrading(gradingNumber(parts[1]!, parts[3]!)) };
  }

  // GET /gradings/:gradingNumber
  if (method === "GET" && parts.length === 2 && parts[0] === "gradings") {
    return { status: 200, json: await readGrading(parts[1]!) };
  }
  void response;
  throw new HttpError(404, "unknown route");
}

async function readGrading(number: string) {
  try {
    const info = await client.describeFlow(number);
    const [score] = await client.getAttributes(number, gradingScore);
    return { gradingNumber: number, status: info.status, score: score?.score };
  } catch (error) {
    if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
      throw new HttpError(404, `no grading ${number}`);
    }
    throw error;
  }
}

const server = createServer((request, response) => {
  route(request, response).then(
    ({ status, json, headers }) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(json));
    },
    (error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 500) console.error(error);
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error), ...(error instanceof HttpError ? error.extra : {}) }));
    },
  );
});
server.listen(port, () => console.log(`controller listening on ${port}`));

async function shutdown(): Promise<void> {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
