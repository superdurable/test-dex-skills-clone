import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { Fieldwork, ended, fieldworkFlowId, startFieldwork } from "./fieldwork.js";
import { type FieldworkInput } from "./panel-service.js";
import { Study, readStudy, startStudy, type StudyInput } from "./study.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function requiredString(value: unknown, label: string, maxBytes = 128): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > maxBytes || !value.isWellFormed()) {
    throw new HttpError(400, `${label} must be a nonempty string of up to ${maxBytes} bytes`);
  }
  return value;
}

function identifier(value: unknown, label: string, maxBytes = 128): string {
  const id = requiredString(value, label, maxBytes);
  if (id === "." || id === ".." || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new HttpError(400, `${label} contains an invalid identifier`);
  }
  return id;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_048_576) throw new HttpError(413, "Request body is too large");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      return data as Record<string, unknown>;
    }
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
  throw new HttpError(400, "Expected a JSON object");
}

function studyInput(body: Record<string, unknown>): StudyInput {
  if (body.kind !== "full" && body.kind !== "quick") {
    throw new HttpError(400, "kind must be full or quick");
  }
  if (!Array.isArray(body.panels) || body.panels.length < 2 || body.panels.length > 500) {
    throw new HttpError(400, "panels must contain 2 to 500 panel IDs");
  }
  const panels = body.panels.map(panel => identifier(panel, "panel ID"));
  if (new Set(panels).size !== panels.length) {
    throw new HttpError(400, "Panel IDs must be unique within a study");
  }
  return {
    studyNumber: identifier(body.studyNumber, "studyNumber"),
    questionnaire: requiredString(body.questionnaire, "questionnaire", 65_536),
    kind: body.kind,
    panels,
  };
}

function response(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function operationId(request: IncomingMessage, action: string, input: unknown): string {
  const key = request.headers["idempotency-key"];
  const token = key === undefined ? randomUUID() : requiredString(key, "Idempotency-Key");
  return createHash("sha256").update(JSON.stringify([action, token, input])).digest("hex");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "Invalid URL-encoded identifier");
  }
}

export function createController(client: Client, study: Study, fieldwork: Fieldwork) {
  const getFieldwork = (number: string) => client.invokeRPC(fieldwork.getState, fieldworkFlowId(number));

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const [, resource, segment, action, extra] = path.split("/");
    if (extra !== undefined) throw new HttpError(404, "Route not found");

    if (req.method === "GET" && path === "/health") {
      return response(res, 200, { ready: true });
    }
    if (req.method === "POST" && path === "/studies") {
      const input = studyInput(await readBody(req));
      const runId = await startStudy(client, study, input, operationId(req, "start-study", input));
      return response(res, 202, { studyNumber: input.studyNumber, runId });
    }
    if (req.method === "GET" && resource === "studies" && segment &&
        (action === undefined || action === "report")) {
      const state = await readStudy(client, decodeSegment(segment));
      if (action === undefined) return response(res, 200, state);
      if (state.report) return response(res, 200, state.report);
      return response(res, 202, { studyNumber: state.studyNumber, status: state.status });
    }

    if (req.method === "POST" && path === "/fieldwork") {
      const body = await readBody(req);
      const fieldworkNumber = identifier(body.fieldworkNumber, "fieldworkNumber", 800);
      if (!/^[A-Za-z0-9._~:-]+$/.test(fieldworkNumber)) {
        throw new HttpError(400, "fieldworkNumber must be safe in a panel-service URL path segment");
      }
      const input: FieldworkInput = {
        fieldworkNumber,
        panelId: requiredString(body.panelId, "panelId"),
        questionnaire: requiredString(body.questionnaire, "questionnaire", 65_536),
      };
      try {
        const runId = await startFieldwork(client, fieldwork, input, operationId(req, "start-fieldwork", input));
        return response(res, 202, { fieldworkNumber: input.fieldworkNumber, runId });
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
        const state = await getFieldwork(input.fieldworkNumber);
        if (state.job.panelId !== input.panelId || state.job.questionnaire !== input.questionnaire) throw error;
        return response(res, ended(state.status) ? 200 : 202, {
          fieldworkNumber: input.fieldworkNumber, runId: state.runId,
        });
      }
    }
    if (resource === "fieldwork" && segment) {
      const number = decodeSegment(segment);
      if (req.method === "GET" && action === undefined) {
        const runId = new URL(req.url!, "http://localhost").searchParams.get("runId") ?? undefined;
        const state = await client.invokeRPC(fieldwork.getState, fieldworkFlowId(number), runId);
        return response(res, 200, state);
      }
      if (req.method === "POST" && action === "retry") {
        const state = await getFieldwork(number);
        const runId = await startFieldwork(
          client, fieldwork, { ...state.job, firstRunId: state.firstRunId },
          operationId(req, "retry-fieldwork", number), true,
        );
        return response(res, 202, { fieldworkNumber: number, runId });
      }
      if (req.method === "POST" && action === "stop") {
        const state = await getFieldwork(number);
        if (ended(state.status)) return response(res, 200, state);
        try {
          await client.invokeRPCWithOptions(
            fieldwork.requestStop, fieldworkFlowId(number), { reason: "operator" },
            { requestId: operationId(req, "stop-fieldwork", state.runId) }, state.runId,
          );
        } catch (error) {
          if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
          const current = await client.invokeRPC(fieldwork.getState, fieldworkFlowId(number), state.runId);
          if (!ended(current.status)) throw error;
          return response(res, 200, current);
        }
        return response(res, 202, { fieldworkNumber: number, runId: state.runId, stopRequested: true });
      }
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((req, res) => {
    void route(req, res).catch((error: unknown) => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
      } else if (error instanceof HttpError) {
        response(res, error.status, { error: error.message });
      } else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        response(res, 404, { error: "Run not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        response(res, 409, { error: "The number is already in use or the fieldwork is still active" });
      } else if (error instanceof RpcLockConflictError || error instanceof FlowClosingError) {
        response(res, 409, { error: "The run is busy. Retry the request." });
      } else {
        console.error(error);
        response(res, 500, { error: "Request failed" });
      }
    });
  });
}
