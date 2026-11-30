import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, RpcLockConflictError,
} from "@superdurable/dex";
import {
  GradingFlow, gradingRequestAttr, gradingScore, gradingStatus,
} from "./grading-flow.js";
import {
  EMPTY_STATS, MAX_WAITING, SessionFlow, gradingNumberFor, sessionStats, submitSheetsOptions,
  type Admission, type Sheet,
} from "./session-flow.js";

const sessionFlowId = (sessionNumber: string) => `session-${sessionNumber}`;

export type SubmitOutcome =
  | { status: "ok"; results: Record<string, Admission> }
  | { status: "ended" }
  | { status: "unknown-session" }
  | { status: "busy" };

/** The user actions on the marking process, as plain async functions over the Dex Client. */
export class MarkingController {
  public constructor(
    private readonly client: Client,
    private readonly sessionFlow: SessionFlow,
    private readonly gradingFlow: GradingFlow,
  ) {}

  /** Opens a session with the first batch of sheets. */
  public async startSession(sessionNumber: string, sheets: readonly Sheet[]): Promise<"started" | "already-exists"> {
    const unique = new Set(sheets.map((s) => s.sheetId));
    if (unique.size === 0 || unique.size > MAX_WAITING) {
      throw new RangeError(`the first batch needs between 1 and ${MAX_WAITING} distinct sheets`);
    }
    try {
      await this.client.startFlow(this.sessionFlow, sessionFlowId(sessionNumber), { sessionNumber, sheets }, {
        requestId: `start-session-${sessionNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "already-exists";
      throw error;
    }
  }

  /** A scanning station sends a burst of sheets. Per sheet: accepted, duplicate, or full (send again later). */
  public async submitSheets(sessionNumber: string, sheets: readonly Sheet[]): Promise<SubmitOutcome> {
    const flowId = sessionFlowId(sessionNumber);
    try {
      const out = await this.client.invokeRPCWithOptions(
        this.sessionFlow.submitSheets, flowId, sheets, submitSheetsOptions(sheets),
      );
      return { status: "ok", results: out.results };
    } catch (error: unknown) {
      if (error instanceof RpcLockConflictError) return { status: "busy" };
      console.error("submitSheets failed", error);
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError || error instanceof FlowNotFoundError) {
        try {
          const info = await this.client.describeFlow(flowId);
          return { status: info.status === "running" ? "busy" : "ended" };
        } catch (describeError: unknown) {
          if (describeError instanceof FlowNotFoundError) return { status: "unknown-session" };
          throw describeError;
        }
      }
      throw error;
    }
  }

  /** Graded, being graded and waiting sheets of a session. */
  public async getSession(sessionNumber: string) {
    const flowId = sessionFlowId(sessionNumber);
    try {
      const [stats] = await this.client.getAttributes(flowId, sessionStats);
      const s = stats ?? EMPTY_STATS;
      const info = await this.client.describeFlow(flowId);
      return {
        sessionNumber,
        state: info.status === "running" ? "open" : "ended",
        graded: s.graded,
        failed: s.failed,
        grading: s.grading,
        waiting: s.queued[0] + s.queued[1],
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Looks a grading job up by its own grading number. */
  public async getGrading(gradingNumber: string) {
    try {
      const [status, score, request] = await this.client.getAttributes(
        gradingNumber, gradingStatus, gradingScore, gradingRequestAttr,
      );
      const info = await this.client.describeFlow(gradingNumber);
      return { gradingNumber, flowStatus: info.status, status: status ?? "pending", score, request };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Marker action: regrade a sheet by its grading number (starts a new run once the last one ended). */
  public async regrade(gradingNumber: string): Promise<"started" | "running" | "not-found"> {
    const current = await this.getGrading(gradingNumber);
    if (!current?.request) return "not-found";
    try {
      await this.client.startFlow(this.gradingFlow, gradingNumber, current.request, {
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        timeoutMs: 8 * 3_600_000,
        timeoutPolicy: "fail",
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "running";
      throw error;
    }
  }
}

async function readJson(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function toSheets(value: unknown): Sheet[] {
  if (!Array.isArray(value)) throw new TypeError("sheets must be an array");
  return value.map((s) => {
    if (typeof s?.sheetId !== "string" || typeof s?.candidateNumber !== "string") throw new TypeError("bad sheet");
    return { sheetId: s.sheetId, candidateNumber: s.candidateNumber };
  });
}

/**
 * Minimal HTTP surface (no UI):
 *   POST /sessions                      {sessionNumber, sheets}        start a session
 *   POST /sessions/:n/sheets            {sheets}                       station sends sheets (409 ended, 429 full/busy)
 *   GET  /sessions/:n                                                  graded / grading / waiting counts
 *   GET  /gradings/:gradingNumber                                      look a grading job up
 *   POST /gradings/:gradingNumber/regrade
 */
export function createHttpController(controller: MarkingController): Server {
  return createServer((request, response) => {
    void handle(controller, request, response).catch((error: unknown) => {
      const bad = error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError;
      reply(response, bad ? 400 : 500, { error: String((error as Error)?.message ?? error) });
    });
  });
}

async function handle(c: MarkingController, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const method = request.method ?? "GET";
  if (method === "POST" && parts.length === 1 && parts[0] === "sessions") {
    const body = await readJson(request);
    if (typeof body.sessionNumber !== "string") throw new TypeError("sessionNumber required");
    const outcome = await c.startSession(body.sessionNumber, toSheets(body.sheets));
    return reply(response, outcome === "started" ? 201 : 409, { status: outcome });
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "sessions" && parts[2] === "sheets") {
    const outcome = await c.submitSheets(parts[1]!, toSheets((await readJson(request)).sheets));
    if (outcome.status === "ended") return reply(response, 409, { error: "session ended", ...outcome });
    if (outcome.status === "unknown-session") return reply(response, 404, outcome);
    if (outcome.status === "busy") return reply(response, 429, { error: "try again later", ...outcome });
    const anyRetry = Object.values(outcome.results).some((r) => r === "full" || r === "not-ready");
    return reply(response, anyRetry ? 429 : 200, outcome);
  }
  if (method === "GET" && parts.length === 2 && parts[0] === "sessions") {
    const session = await c.getSession(parts[1]!);
    return session ? reply(response, 200, session) : reply(response, 404, { error: "unknown session" });
  }
  if (method === "GET" && parts.length === 2 && parts[0] === "gradings") {
    const grading = await c.getGrading(parts[1]!);
    return grading ? reply(response, 200, grading) : reply(response, 404, { error: "unknown grading" });
  }
  if (method === "POST" && parts.length === 3 && parts[0] === "gradings" && parts[2] === "regrade") {
    const outcome = await c.regrade(parts[1]!);
    return reply(response, outcome === "not-found" ? 404 : outcome === "running" ? 409 : 202, { status: outcome });
  }
  reply(response, 404, { error: "not found" });
}
