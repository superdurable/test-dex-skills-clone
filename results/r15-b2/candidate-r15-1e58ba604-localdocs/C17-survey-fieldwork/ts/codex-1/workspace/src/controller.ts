import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, InitialAttribute } from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import {
  HttpError, STUDY_FIELDWORK_PREFIX, digest, fieldworkFlowId, identifier, object,
  readFieldwork, studyFlowId,
} from "./domain.js";
import type { FieldworkAccess } from "./fieldwork-access.js";
import { readStudy, studyInput, studyProgress, studyReport } from "./study.js";
import type { StudyFlow } from "./study.js";

const MAX_BODY_BYTES = 1024 * 1024;

function parse<T>(decode: (value: unknown) => T, value: unknown): T {
  try {
    return decode(value);
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : "Invalid request");
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 1 MiB");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a valid JSON request body");
  }
}

function respond(response: ServerResponse, status: number, payload: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function pathId(segment: string): string {
  try {
    return identifier(decodeURIComponent(segment), "number");
  } catch {
    throw new HttpError(400, "Invalid number in URL");
  }
}

export function createController(client: Client, study: StudyFlow, fieldwork: FieldworkAccess) {
  // Admission for retries is local to this one controller. Dex still enforces
  // no active run, and a replay carries the same request ID as its predecessor.
  const retryQueues = new Map<string, Promise<unknown>>();

  function retryFieldwork(fieldworkNumber: string, expectedRunId: string) {
    const pending = retryQueues.get(fieldworkNumber) ?? Promise.resolve();
    const next = pending.catch(() => undefined).then(async () => {
      const current = await fieldwork.readLatest(fieldworkNumber);
      if (current.input.previousRunId === expectedRunId) return current.runId;
      if (current.runId !== expectedRunId || current.dexStatus === "running") {
        throw new HttpError(409, "Retry requires the runId of the latest ended fieldwork");
      }
      return fieldwork.start({
        ...current.input,
        previousRunId: current.runId,
        originalRunId: current.input.originalRunId ?? current.runId,
      }, `retry:${current.runId}`, true);
    });
    retryQueues.set(fieldworkNumber, next);
    return next.finally(() => {
      if (retryQueues.get(fieldworkNumber) === next) retryQueues.delete(fieldworkNumber);
    });
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? "").split("?")[0].split("/").slice(1);
    const [resource, number, action] = path;
    const method = request.method;

    if (method === "GET" && resource === "health" && path.length === 1) {
      return respond(response, 200, { status: "ready" });
    }
    if (method === "POST" && resource === "studies" && path.length === 1) {
      const input = parse(readStudy, await readJson(request));
      const runId = await client.startFlow(study, studyFlowId(input.studyNumber), input, {
        requestId: `start:${digest(input)}`,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(studyInput, input)],
      });
      return respond(response, 202, { studyNumber: input.studyNumber, runId });
    }
    if (method === "GET" && resource === "studies" && number) {
      const studyNumber = pathId(number);
      const id = studyFlowId(studyNumber);
      if (path.length === 2) {
        const { status: dexStatus } = await client.describeFlow(id);
        const [input, state] = await client.getAttributes(id, studyInput, studyProgress);
        if (!input) throw new Error("Study is missing its input");
        return respond(response, 200, {
          studyNumber,
          kind: input.kind,
          questionnaire: input.questionnaire,
          dexStatus,
          phase: state?.phase ?? "starting",
          panels: state?.panels ?? input.panels.map((panelId) => ({ panelId })),
        });
      }
      if (path.length === 3 && action === "report") {
        const { status: dexStatus } = await client.describeFlow(id);
        const [report, state] = await client.getAttributes(id, studyReport, studyProgress);
        if (report) return respond(response, 200, report);
        if (dexStatus !== "running") {
          return respond(response, 409, { studyNumber, dexStatus, error: "Study ended without a report" });
        }
        return respond(response, 202, { studyNumber, phase: state?.phase ?? "starting" });
      }
    }

    if (method === "POST" && resource === "fieldwork" && path.length === 1) {
      const parsed = parse(readFieldwork, await readJson(request));
      const { fieldworkNumber, panelId, questionnaire } = parsed;
      if (fieldworkNumber.startsWith(STUDY_FIELDWORK_PREFIX) || fieldworkNumber === "." || fieldworkNumber === "..") {
        throw new HttpError(400, "Fieldwork number is reserved");
      }
      const input = { fieldworkNumber, panelId, questionnaire };
      const runId = await fieldwork.start(input, `start:${digest(input)}`);
      return respond(response, 202, { fieldworkNumber, runId });
    }
    if (resource === "fieldwork" && number) {
      const fieldworkNumber = pathId(number);
      if (path.length === 2 && method === "GET") {
        const { input, runId, dexStatus, progress, outcome } = await fieldwork.readLatest(fieldworkNumber);
        const state = dexStatus === "running" ? progress : outcome ?? { status: "failed" };
        return respond(response, 200, {
          fieldworkNumber, panelId: input.panelId, questionnaire: input.questionnaire, runId, dexStatus, ...state,
        });
      }
      if (path.length === 3 && method === "POST" && action === "stop") {
        const info = await client.describeFlow(fieldworkFlowId(fieldworkNumber));
        const accepted = info.status === "running" && await fieldwork.requestStop(fieldworkNumber, info.runId, "manual");
        return respond(response, accepted ? 202 : 200, { fieldworkNumber, runId: info.runId, accepted });
      }
      if (path.length === 3 && method === "POST" && action === "retry") {
        const expectedRunId = parse((value) => identifier(object(value).runId, "runId"), await readJson(request));
        const runId = await retryFieldwork(fieldworkNumber, expectedRunId);
        return respond(response, 202, { fieldworkNumber, runId });
      }
    }
    throw new HttpError(404, "Unknown route");
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) return respond(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return respond(response, 404, { error: "Number was not found" });
      }
      if (error instanceof FlowAlreadyStartedError) return respond(response, 409, { error: "Number is already in use" });
      console.error(error);
      if (error instanceof DexServiceError) return respond(response, 503, { error: "Dex request failed. Retry the request." });
      return respond(response, 500, { error: "Internal error" });
    });
  });
}
