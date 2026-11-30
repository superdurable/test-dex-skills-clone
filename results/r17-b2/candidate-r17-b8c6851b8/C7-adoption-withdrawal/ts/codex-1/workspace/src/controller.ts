import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { AdoptionFlow, applicationFlowId, applicationState, startAdoption } from "./adoption.js";
import { HomeVisitFlow, startHomeVisit, visitDetails, visitFlowId, visitState, type VisitInput } from "./home-visit.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type JsonObject = Record<string, unknown>;

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 16_384) throw new HttpError(413, "Request body is too large");
    chunks.push(bytes);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonObject;
  } catch {
    // Report the same validation error for malformed JSON and non-object JSON.
  }
  throw new HttpError(400, "Expected a JSON object");
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 512) {
    throw new HttpError(400, `${field} must be a non-empty string of at most 512 characters`);
  }
  return value;
}

function optionalText(body: JsonObject, field: string): string | undefined {
  return body[field] === undefined ? undefined : requiredText(body[field], field);
}

function businessNumber(value: unknown, field: string): string {
  const maximum = field === "visitNumber" ? 129 : 120;
  if (typeof value !== "string" || value.length > maximum || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    throw new HttpError(400, `${field} must be 1–${maximum} letters, digits, periods, underscores, or hyphens and start with a letter or digit`);
  }
  return value;
}

function optionalNumber(body: JsonObject, field: string): string | undefined {
  return body[field] === undefined ? undefined : businessNumber(body[field], field);
}

function requestKey(request: IncomingMessage, operation: string, input: object, fallback = ""): string {
  const header = request.headers["idempotency-key"];
  const key = header === undefined ? fallback : requiredText(header, "Idempotency-Key");
  return createHash("sha256").update(JSON.stringify([operation, input, key])).digest("hex");
}

function inactive(error: unknown): boolean {
  return error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError;
}

export function createController(client: Client, adoptions: AdoptionFlow, visits: HomeVisitFlow) {
  async function getApplication(applicationNumber: string) {
    const flowId = applicationFlowId(applicationNumber);
    const info = await client.describeFlow(flowId);
    const [state] = await client.getFlowRunAttributes(flowId, info.runId, applicationState);
    if (!state) throw new HttpError(404, "Application not found");
    return { ...state, runId: info.runId, flowStatus: info.status };
  }

  async function getVisit(visitNumber: string) {
    const flowId = visitFlowId(visitNumber);
    const info = await client.describeFlow(flowId);
    const [details, state] = await client.getFlowRunAttributes(flowId, info.runId, visitDetails, visitState);
    if (!details || !state) throw new HttpError(404, "Visit not found");
    return { details, state, runId: info.runId, flowStatus: info.status };
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const [, resource, rawNumber, action, extra] = pathname.split("/");
    if (extra !== undefined || (resource !== "applications" && resource !== "visits")) {
      throw new HttpError(404, "Route not found");
    }

    if (resource === "applications" && pathname === "/applications" && request.method === "POST") {
      const body = await readBody(request);
      const input = {
        applicationNumber: businessNumber(body.applicationNumber, "applicationNumber"),
        applicant: requiredText(body.applicant, "applicant"),
        animal: requiredText(body.animal, "animal"),
      };
      const runId = await startAdoption(client, adoptions, input, requestKey(request, "start-application", input));
      return send(response, 202, { applicationNumber: input.applicationNumber, runId });
    }

    if (resource === "visits" && pathname === "/visits" && request.method === "POST") {
      const body = await readBody(request);
      const input = {
        visitNumber: businessNumber(body.visitNumber, "visitNumber"),
        applicationNumber: optionalNumber(body, "applicationNumber"),
        applicant: optionalText(body, "applicant"),
        animal: optionalText(body, "animal"),
      };
      const runId = await startHomeVisit(client, visits, input, requestKey(request, "start-visit", input));
      return send(response, 202, { visitNumber: input.visitNumber, runId });
    }

    if (rawNumber === undefined) throw new HttpError(404, "Route not found");
    const id = businessNumber(rawNumber, resource === "applications" ? "applicationNumber" : "visitNumber");

    if (resource === "applications") {
      if (request.method === "GET" && action === undefined) {
        return send(response, 200, await getApplication(id));
      }
      if (request.method === "POST" && action === "withdraw") {
        try {
          const output = await client.invokeRPCWithOptions(adoptions.withdraw, applicationFlowId(id),
            { requestId: requestKey(request, "withdraw", { id }) });
          return send(response, 200, output);
        } catch (error) {
          if (!inactive(error)) throw error;
          return send(response, 200, { accepted: false, status: (await getApplication(id)).status });
        }
      }
      if (request.method === "POST" && action === "decision") {
        const { decision } = await readBody(request);
        if (decision !== "approve" && decision !== "decline") {
          throw new HttpError(400, 'decision must be "approve" or "decline"');
        }
        try {
          const output = await client.invokeRPCWithOptions(adoptions.decide, applicationFlowId(id), { decision },
            { requestId: requestKey(request, "decision", { id, decision }, randomUUID()) });
          return send(response, output.accepted ? 202 : 409, output);
        } catch (error) {
          if (!inactive(error)) throw error;
          return send(response, 409, { accepted: false, status: (await getApplication(id)).status });
        }
      }
    } else {
      if (request.method === "GET" && action === undefined) {
        return send(response, 200, await getVisit(id));
      }
      if (request.method === "POST" && action === "stop") {
        const { runId } = await getVisit(id);
        try {
          const accepted = await client.invokeRPCWithOptions(visits.stop, visitFlowId(id),
            { requestId: requestKey(request, "stop-visit", { id, runId }) }, runId);
          return send(response, accepted ? 202 : 200, { accepted, runId });
        } catch (error) {
          if (!inactive(error)) throw error;
          return send(response, 200, { accepted: false, runId });
        }
      }
      if (request.method === "POST" && action === "retry") {
        const { details } = await getVisit(id);
        const input: VisitInput = { ...details, awaitActivation: undefined };
        const runId = await startHomeVisit(client, visits, input,
          requestKey(request, "retry-visit", { id }, randomUUID()), true);
        return send(response, 202, { visitNumber: id, runId });
      }
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    dispatch(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError) return send(response, 404, { error: "Record not found" });
      if (error instanceof FlowAlreadyStartedError) return send(response, 409, { error: "A conflicting run exists" });
      if (error instanceof RpcLockConflictError) return send(response, 503, { error: "Record is busy. Retry the request." });
      if (error instanceof DexServiceError) {
        console.error("Dex operation failed", error.operation, error.code, error.subStatus, error.detail);
        return send(response, 503, { error: "Dex operation failed. Read the current state before retrying." });
      }
      console.error(error);
      return send(response, 500, { error: "Internal server error" });
    });
  });
}
