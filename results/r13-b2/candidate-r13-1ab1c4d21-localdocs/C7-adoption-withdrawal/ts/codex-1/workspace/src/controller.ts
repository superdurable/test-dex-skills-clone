import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { adoptionFlowId, readAdoption, startAdoption } from "./adoption.js";
import type { AdoptionFlow } from "./adoption.js";
import { startVisit, visitFlowId } from "./home-visit.js";
import type { HomeVisitFlow } from "./home-visit.js";

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function send(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 16_384) throw new RequestError(413, "Request body is too large");
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Expected a JSON object");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function field(input: Record<string, unknown>, name: string, maxLength = 500): string {
  const value = input[name];
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new RequestError(400, `Expected a nonempty ${name} of at most ${maxLength} characters`);
  }
  return value.trim();
}

function businessNumber(value: string, name: string, maxLength: number) {
  if (
    !value || value.length > maxLength || value !== value.trim() ||
    value === "." || value === ".." || /[/\\:$\u0000-\u001f\u007f]/u.test(value)
  ) throw new RequestError(400, `Invalid ${name}`);
  return value;
}

function replayKey(operation: string, ...input: unknown[]) {
  return `${operation}:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`;
}

async function retryLock<T>(invoke: () => Promise<T>): Promise<T> {
  for (let waitMs = 10; ; waitMs = Math.min(waitMs * 2, 250)) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError)) throw error;
      if (waitMs >= 250) throw error;
      await delay(waitMs);
    }
  }
}

function inactive(error: unknown) {
  return error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError;
}

export function createController(client: Client, adoption: AdoptionFlow, visit: HomeVisitFlow) {
  async function readApplication(flowId: string) {
    const state = await readAdoption(client, flowId);
    if (!state) throw new RequestError(404, "Application not found");
    return state;
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const parts = pathname.split("/").slice(1).map(decodeURIComponent);
    const [resource, number, action] = parts;
    const method = request.method;

    if (resource === "applications") {
      if (method === "POST" && parts.length === 1) {
        const input = await body(request);
        const details = {
          applicationNumber: businessNumber(field(input, "applicationNumber", 120), "applicationNumber", 120),
          applicant: field(input, "applicant"),
          animal: field(input, "animal"),
        };
        const runId = await startAdoption(client, adoption, details, replayKey("apply", details));
        return send(response, 202, { applicationNumber: details.applicationNumber, runId });
      }

      if (number && parts.length <= 3) {
        const flowId = adoptionFlowId(businessNumber(number, "applicationNumber", 120));
        if (method === "GET" && parts.length === 2) {
          return send(response, 200, await readApplication(flowId));
        }
        if (method === "POST" && action === "withdraw") {
          try {
            const result = await retryLock(() => client.invokeRPC(adoption.withdraw, flowId));
            return send(response, result.accepted ? 202 : 200, result);
          } catch (error) {
            if (!inactive(error)) throw error;
            const state = await readApplication(flowId);
            return send(response, 200, { accepted: false, status: state.status });
          }
        }

        if (method === "POST" && action === "decision") {
          const { decision } = await body(request);
          if (decision !== "approve" && decision !== "decline") {
            throw new RequestError(400, 'Expected decision "approve" or "decline"');
          }
          try {
            const result = await retryLock(() => client.invokeRPC(adoption.decide, flowId, { decision }));
            return send(response, result.accepted ? 202 : 409, result);
          } catch (error) {
            if (!inactive(error)) throw error;
            const state = await readApplication(flowId);
            return send(response, 409, { accepted: false, status: state.status });
          }
        }
      }
    }

    if (resource === "visits") {
      if (method === "POST" && parts.length === 1) {
        const input = await body(request);
        const details = {
          visitNumber: businessNumber(field(input, "visitNumber", 160), "visitNumber", 160),
          applicationNumber: input.applicationNumber === undefined ? undefined : field(input, "applicationNumber", 120),
          applicant: input.applicant === undefined ? undefined : field(input, "applicant"),
          animal: input.animal === undefined ? undefined : field(input, "animal"),
        };
        const runId = await startVisit(client, visit, details, replayKey("start-visit", details));
        return send(response, 202, { visitNumber: details.visitNumber, runId });
      }

      if (number && parts.length <= 3) {
        const flowId = visitFlowId(businessNumber(number, "visitNumber", 160));
        if (method === "GET" && parts.length === 2) {
          const runId = new URL(request.url ?? "/", "http://localhost").searchParams.get("runId");
          return send(response, 200, await client.invokeRPC(visit.readRun, flowId, runId ?? undefined));
        }
        if (method === "POST" && action === "stop") {
          const current = await client.invokeRPC(visit.readRun, flowId);
          try {
            const result = await retryLock(() => client.invokeRPC(visit.stop, flowId, current.runId));
            return send(response, result.accepted ? 202 : 200, { ...result, runId: current.runId });
          } catch (error) {
            if (!inactive(error)) throw error;
            return send(response, 200, { accepted: false, runId: current.runId });
          }
        }
        if (method === "POST" && action === "retry") {
          const input = await body(request);
          const requestId = replayKey("retry-visit", field(input, "requestId", 200));
          const current = await client.invokeRPC(visit.readRun, flowId);
          if (current.requestId === requestId) {
            return send(response, 202, { visitNumber: number, runId: current.runId });
          }
          const { visitNumber, applicationNumber, applicant, animal } = current;
          const runId = await startVisit(client, visit, { visitNumber, applicationNumber, applicant, animal }, requestId, true);
          return send(response, 202, { visitNumber, runId });
        }
      }
    }

    send(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (error instanceof RequestError) return send(response, error.status, { error: error.message });
      if (error instanceof URIError) return send(response, 400, { error: "Malformed URL" });
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "Record not found" });
      }
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "Number is already in use" });
      }
      if (error instanceof RpcLockConflictError || error instanceof FlowClosingError) {
        return send(response, 503, { error: "Record is changing. Retry the request." });
      }
      console.error(error);
      send(response, 500, { error: "Request failed" });
    });
  });
}
