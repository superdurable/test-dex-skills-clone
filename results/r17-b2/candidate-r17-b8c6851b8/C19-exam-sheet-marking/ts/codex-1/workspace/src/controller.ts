import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { gradeState } from "./grading.js";
import { gradingId, MAX_GRADING, MAX_WAITING } from "./model.js";
import type { Sheet, Work } from "./model.js";
import { newSession, sessionState } from "./session.js";
import type { Admission, MarkingSessionFlow } from "./session.js";

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAfter?: number) {
    super(code);
  }
}

function digest(...values: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

const markingId = (sessionNumber: string) => `marking-${digest(sessionNumber)}`;
const regradingId = (sessionNumber: string) => `regrading-${digest(sessionNumber)}`;

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 128) {
    throw new HttpError(400, "invalid_identifier");
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "expected_object");
  }
  return value as Record<string, unknown>;
}

function readSheet(value: unknown): Sheet {
  const sheet = object(value);
  return { sheet_id: identifier(sheet.sheet_id), candidate_number: identifier(sheet.candidate_number) };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > 4 * 1024 * 1024) {
      request.resume();
      throw new HttpError(413, "request_too_large");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function enforceAdmission(status: Admission): void {
  if (status === "full") {
    throw new HttpError(429, "session_full", 2);
  }
  if (status === "ended") {
    throw new HttpError(410, "session_ended");
  }
}

export class MarkingController {
  constructor(
    private readonly client: Client,
    private readonly marking: MarkingSessionFlow,
  ) {}

  async startSession(payload: unknown) {
    const body = object(payload);
    const sessionNumber = identifier(body.sessionNumber);
    if (!Array.isArray(body.sheets) || body.sheets.length === 0) {
      throw new HttpError(400, "expected_nonempty_batch");
    }
    if (body.sheets.length > MAX_GRADING + MAX_WAITING) {
      throw new HttpError(413, "batch_too_large");
    }

    const sheets = body.sheets.map(readSheet);
    const key = digest(sessionNumber, sheets);
    const batch = sheets.map((sheet, index): Work => ({
      kind: "firstGrade", sessionNumber, sheet, gradingNumber: digest("batch", key, index),
    }));
    const { active, attributes } = newSession(sessionNumber, batch);
    await this.client.startFlow(this.marking, markingId(sessionNumber), active, {
      requestId: key, ignoreAlreadyStarted: true, attributes,
    });
    return { sessionNumber, gradingNumbers: batch.map(({ gradingNumber }) => gradingNumber) };
  }

  async submitSheet(sessionNumber: string, payload: unknown, key: string = randomUUID()) {
    const sheet = readSheet(payload);
    const gradingNumber = digest("sheet", sessionNumber, identifier(key), sheet);
    const work: Work = { kind: "firstGrade", sessionNumber, gradingNumber, sheet };
    const flowId = markingId(sessionNumber);
    try {
      enforceAdmission(await this.admit(flowId, work, gradingNumber));
    } catch (error) {
      if (error instanceof FlowClosingError) {
        throw new HttpError(410, "session_ended");
      }
      if (error instanceof FlowNotActiveOrNotFoundError) {
        const { status } = await this.client.describeFlow(flowId);
        if (status === "completed") {
          throw new HttpError(410, "session_ended");
        }
        throw new HttpError(409, "session_unavailable");
      }
      throw error;
    }
    return { gradingNumber };
  }

  async getSession(sessionNumber: string) {
    const [state] = await this.client.getAttributes(markingId(sessionNumber), sessionState);
    if (!state) {
      throw new HttpError(404, "session_not_found");
    }
    const { active, ...progress } = state;
    return { ...progress, grading: active.length };
  }

  async getGrading(gradingNumber: string) {
    const [state] = await this.client.getAttributes(gradingId(gradingNumber), gradeState);
    if (!state) {
      throw new HttpError(404, "grading_not_found");
    }
    return state;
  }

  async regrade(gradingNumber: string) {
    const grade = await this.getGrading(gradingNumber);
    try {
      const progress = await this.getSession(grade.sessionNumber);
      if (progress.status !== "ended") {
        throw new HttpError(409, "marking_session_open");
      }
    } catch (error) {
      // A grading record proves a session existed. Dex purges only closed runs.
      if (!(error instanceof FlowNotFoundError)) throw error;
    }
    if (grade.status === "grading") {
      throw new HttpError(409, "grading_in_progress");
    }

    const work: Work = { kind: "regrade", gradingNumber, expectedRevision: grade.revision };
    const flowId = regradingId(grade.sessionNumber);
    const { active, attributes } = newSession(grade.sessionNumber, [work]);
    const requestId = digest("regrade", gradingNumber, grade.revision);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const status = await this.admit(flowId, work, requestId);
        if (status !== "ended") {
          enforceAdmission(status);
          return { gradingNumber, revision: grade.revision + 1 };
        }
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) {
          throw error;
        }
      }

      try {
        await this.client.startFlow(this.marking, flowId, active, {
          attributes, requestId, ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        });
        return { gradingNumber, revision: grade.revision + 1 };
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError)) {
          throw error;
        }
      }
    }
    throw new HttpError(503, "regrade_intake_busy", 2);
  }

  private async admit(flowId: string, work: Work, requestId: string): Promise<Admission> {
    for (let attempt = 0; ; attempt++) {
      try {
        const { status } = await this.client.invokeRPCWithOptions(
          this.marking.admit, flowId, work, { requestId },
        );
        return status;
      } catch (error) {
        if (!(error instanceof RpcLockConflictError) || attempt === 7) throw error;
        await delay(Math.min(20 * 2 ** attempt, 250) + Math.random() * 40);
      }
    }
  }
}

export function createControllerServer(controller: MarkingController) {
  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof HttpError) {
        if (error.retryAfter) response.setHeader("retry-after", error.retryAfter);
        send(response, error.status, { error: error.code });
      } else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        const code = request.url?.startsWith("/sessions/") ? "session_not_found" : "grading_not_found";
        send(response, 404, { error: code });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "session_number_in_use" });
      } else if (error instanceof RpcLockConflictError) {
        response.setHeader("retry-after", "2");
        send(response, 503, { error: "intake_busy" });
      } else if (error instanceof URIError) {
        send(response, 400, { error: "invalid_path" });
      } else if (error instanceof DexServiceError) {
        console.error("Dex operation failed", error);
        send(response, 503, { error: "dex_unavailable" });
      } else {
        console.error("Controller operation failed", error);
        send(response, 500, { error: "internal_error" });
      }
    });
  });

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === "/sessions" && request.method === "POST") {
      send(response, 202, await controller.startSession(await readJson(request)));
      return;
    }
    const match = /^\/(sessions|gradings)\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
    if (match) {
      const [, resource, rawId, action] = match;
      const id = identifier(decodeURIComponent(rawId));
      if (resource === "sessions" && action === "sheets" && request.method === "POST") {
        const key = request.headers["idempotency-key"];
        if (Array.isArray(key)) throw new HttpError(400, "invalid_idempotency_key");
        send(response, 202, await controller.submitSheet(id, await readJson(request), key));
        return;
      }
      if (!action && request.method === "GET") {
        const result = resource === "sessions" ? await controller.getSession(id) : await controller.getGrading(id);
        send(response, 200, result);
        return;
      }
      if (resource === "gradings" && action === "regrade" && request.method === "POST") {
        request.resume();
        send(response, 202, await controller.regrade(id));
        return;
      }
    }
    send(response, 404, { error: "route_not_found" });
  }
}
