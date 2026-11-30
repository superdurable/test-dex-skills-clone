import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, type Client } from "@superdurable/dex";
import { fieldworkRequest, InputError, object, requiredString, studyRequest } from "./domain.js";
import type { FieldworkJobs } from "./fieldwork.js";
import { readStudy, startStudy, type StudyFlow } from "./study.js";

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) {
      request.resume();
      throw new InputError("JSON body exceeds 2 MiB");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InputError("Expected valid JSON");
  }
}

function routeNumber(encoded: string, field: string, max: number): string {
  try {
    return requiredString(decodeURIComponent(encoded), field, max);
  } catch (error) {
    if (error instanceof URIError) throw new InputError("Invalid URL encoding");
    throw error;
  }
}

export function createController(client: Client, studies: StudyFlow, jobs: FieldworkJobs) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "/").split("?", 1)[0];
    const method = request.method;
    if (method === "GET" && path === "/health") {
      return send(response, 200, { status: "ready" });
    }

    if (method === "POST" && path === "/studies") {
      const study = studyRequest(await readJson(request));
      const runId = await startStudy(client, studies, study);
      return send(response, 202, { studyNumber: study.studyNumber, runId });
    }

    const studyRoute = /^\/studies\/([^/]+)(\/report)?$/.exec(path);
    if (method === "GET" && studyRoute) {
      const studyNumber = routeNumber(studyRoute[1], "studyNumber", 128);
      const state = await readStudy(client, studyNumber);
      if (!studyRoute[2]) return send(response, 200, state);
      if (state.report) return send(response, 200, state.report);
      return send(response, state.status === "running" ? 202 : 409, state);
    }

    if (method === "POST" && path === "/fieldwork") {
      const body = object(await readJson(request));
      const fieldwork = fieldworkRequest(body);
      const operationId = requiredString(body.requestId, "requestId");
      const result = await jobs.start(fieldwork, `operator:${operationId}`);
      return send(response, result.admitted ? 202 : 409, { fieldworkNumber: fieldwork.fieldworkNumber, ...result });
    }

    const fieldworkRoute = /^\/fieldwork\/([^/]+)(?:\/(retry|stop))?$/.exec(path);
    if (fieldworkRoute) {
      const number = routeNumber(fieldworkRoute[1], "fieldworkNumber", 300);
      const action = fieldworkRoute[2];
      if (method === "GET" && !action) return send(response, 200, await jobs.lookup(number));
      if (method === "POST" && action === "stop") {
        const state = await jobs.lookup(number);
        if (state.status !== "running") return send(response, 200, state);
        await jobs.stop(number, state.runId);
        return send(response, 202, { fieldworkNumber: number, runId: state.runId, stopRequested: true });
      }
      if (method === "POST" && action === "retry") {
        const body = object(await readJson(request));
        const operationId = requiredString(body.requestId, "requestId");
        const state = await jobs.lookup(number);
        const result = await jobs.start(state.request, `retry:${operationId}`);
        return send(response, result.admitted ? 202 : 409, { fieldworkNumber: number, ...result });
      }
    }

    send(response, 404, { error: "Unknown route" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof InputError) return send(response, 400, { error: error.message });
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "This number is already in use for a different request" });
      }
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "No retained run for this number" });
      }

      console.error(error);
      send(response, 503, { error: "Unable to complete the request" });
    });
  });
}
