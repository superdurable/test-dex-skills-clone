import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, type Client,
} from "@superdurable/dex";
import { fieldworkId, fingerprint, InputError, numberId, object, parseFieldwork, parseStudy, studyId } from "./domain.js";
import { requestFieldworkStop, startFieldwork } from "./fieldwork-client.js";
import { fieldworkOutcome, fieldworkRequest, fieldworkStopRequest, type FieldworkFlow } from "./fieldwork.js";
import { studyProgress, studyReport, studyRequest, type StudyFlow } from "./study.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function body(request: IncomingMessage, optional = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 1 MiB");
    }
    chunks.push(bytes);
  }
  if (optional && size === 0) return {};
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InputError("Expected a JSON request body");
  }
  return object(value);
}

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

function runSelector(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new InputError("runId must be a UUID");
  }
  return value;
}

function operation(input: Record<string, unknown>, action: "start" | "retry"): string {
  const key = input.requestId === undefined ? randomUUID() : numberId(input.requestId, "requestId");
  return fingerprint(action, key);
}

export function controller(client: Client, studies: StudyFlow, fieldwork: FieldworkFlow, ready: () => boolean) {
  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { method } = request;

    if (method === "GET" && url.pathname === "/health") {
      const isReady = ready();
      return send(response, isReady ? 200 : 503, { ready: isReady });
    }

    if (method === "POST" && url.pathname === "/studies") {
      const study = parseStudy(await body(request));
      const runId = await client.startFlow(studies, studyId(study.studyNumber), study, {
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: fingerprint("study", study),
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(studyRequest, study)],
      });
      return send(response, 202, { studyNumber: study.studyNumber, runId });
    }

    const studyMatch = /^\/studies\/([^/]+)(\/report)?$/.exec(url.pathname);
    if (method === "GET" && studyMatch) {
      const number = numberId(decodeURIComponent(studyMatch[1]!), "studyNumber");
      const info = await client.describeFlow(studyId(number));
      const [study, progress, report] = await client.getFlowRunAttributes(
        info.flowId, info.runId, studyRequest, studyProgress, studyReport,
      );
      if (studyMatch[2]) {
        if (report) return send(response, 200, report);
        if (info.status === "running") return send(response, 202, { studyNumber: number, status: info.status });
        throw new HttpError(409, `Study closed with status ${info.status} before producing its report`);
      }
      return send(response, 200, { ...info, study, progress, report });
    }

    if (method === "POST" && url.pathname === "/fieldwork") {
      const input = await body(request);
      const job = parseFieldwork(input);
      const runId = await startFieldwork(client, fieldwork, job, operation(input, "start"), true);
      if (!runId) throw new HttpError(409, "Fieldwork number is active with different details");
      return send(response, 202, { fieldworkNumber: job.fieldworkNumber, runId });
    }

    const fieldworkMatch = /^\/fieldwork\/([^/]+)(?:\/(stop|retry))?$/.exec(url.pathname);
    if (fieldworkMatch) {
      const number = numberId(decodeURIComponent(fieldworkMatch[1]!), "fieldworkNumber");
      const id = fieldworkId(number);
      const action = fieldworkMatch[2];
      if (method === "GET" && !action) {
        const info = await client.describeFlow(id, runSelector(url.searchParams.get("runId")));
        const [job, outcome, stopRequest] = await client.getFlowRunAttributes(
          id, info.runId, fieldworkRequest, fieldworkOutcome, fieldworkStopRequest,
        );
        return send(response, 200, { ...info, fieldwork: job, outcome, stopRequest });
      }
      if (method === "POST" && action) {
        const input = await body(request, true);
        const info = await client.describeFlow(id, runSelector(input.runId));
        if (action === "stop") {
          await requestFieldworkStop(client, fieldwork, number, info.runId, "manual");
          return send(response, 202, { fieldworkNumber: number, runId: info.runId });
        }
        const [job] = await client.getFlowRunAttributes(id, info.runId, fieldworkRequest);
        if (!job) throw new HttpError(409, "The selected run has no fieldwork request");
        const runId = await startFieldwork(client, fieldwork, job, operation(input, "retry"), false, info.status !== "running");
        if (!runId) throw new HttpError(409, "An active fieldwork run must end before it can be retried");
        return send(response, 202, { fieldworkNumber: number, runId });
      }
    }

    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    route(request, response).catch(error => {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof InputError) return send(response, 400, { error: error.message });
      if (error instanceof URIError) return send(response, 400, { error: "Invalid URL encoding" });
      if (error instanceof FlowNotFoundError) return send(response, 404, { error: "Run not found" });
      if (error instanceof FlowAlreadyStartedError) return send(response, 409, { error: "Study number already exists" });
      console.error(error);
      return send(response, 503, { error: "The request could not be completed" });
    });
  });
}
