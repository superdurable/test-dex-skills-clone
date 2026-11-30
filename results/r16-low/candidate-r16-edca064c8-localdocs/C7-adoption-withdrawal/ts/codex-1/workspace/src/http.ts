import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError, FlowNotFoundError, RpcLockConflictError,
} from "@superdurable/dex";
import { isProviderVisitNumber } from "./visit-service.js";
import { RequestError } from "./controller.js";
import type { ShelterController } from "./controller.js";

function reply(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new RequestError(413, "Request body exceeds 16 KiB");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Expected a JSON object");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError(400, "Expected a JSON object");
  }
  return body as Record<string, unknown>;
}

function required(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new RequestError(400, `${field} must be a nonempty string`);
  }
  return value;
}

function identifier(value: unknown, field: string): string {
  const result = required(value, field);
  if (!result.isWellFormed() || result === "." || result === "..") {
    throw new RequestError(400, `${field} must be a valid identifier`);
  }
  return result;
}

function optional(body: Record<string, unknown>, field: string): string | undefined {
  if (body[field] === undefined) return undefined;
  return required(body[field], field);
}

async function route(controller: ShelterController, request: IncomingMessage, response: ServerResponse) {
  const path = (request.url ?? "/").split("?", 1)[0];
  const match = /^\/(applications|home-visits)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/.exec(path);
  if (!match) throw new RequestError(404, "Route was not found");
  const [, collection, encodedNumber, action] = match;
  let id: string | undefined;
  if (encodedNumber) {
    try {
      id = identifier(decodeURIComponent(encodedNumber), "number");
    } catch {
      throw new RequestError(400, "Invalid number in request path");
    }
  }

  if (request.method === "POST" && !id) {
    const body = await readBody(request);
    if (collection === "applications") {
      return reply(response, 202, await controller.startApplication({
        applicationNumber: identifier(body.applicationNumber, "applicationNumber"),
        applicant: required(body.applicant, "applicant"),
        animal: required(body.animal, "animal"),
      }));
    }
    const visitNumber = identifier(body.visitNumber, "visitNumber");
    if (!isProviderVisitNumber(visitNumber)) {
      throw new RequestError(400, "visitNumber must use URL-safe letters, digits, dots, underscores, colons, tildes or hyphens");
    }
    return reply(response, 202, await controller.startVisit({
      visitNumber,
      applicationNumber: optional(body, "applicationNumber"),
      applicant: optional(body, "applicant"),
      animal: optional(body, "animal"),
    }));
  }
  if (request.method === "GET" && id && !action) {
    const data = collection === "applications"
      ? await controller.getApplication(id) : await controller.getVisit(id);
    return reply(response, 200, data);
  }
  if (request.method === "POST" && id) {
    if (collection === "applications" && action === "withdraw") {
      return reply(response, 200, await controller.withdraw(id));
    }
    if (collection === "applications" && action === "decision") {
      const { decision } = await readBody(request);
      if (decision !== "approve" && decision !== "decline") {
        throw new RequestError(400, "decision must be approve or decline");
      }
      const receipt = await controller.decide(id, decision);
      return reply(response, receipt.receipt === "pending" ? 202 : 409, receipt);
    }
    if (collection === "home-visits" && action === "stop") {
      const visit = await controller.stopVisit(id);
      return reply(response, visit.status === "stopping" ? 202 : 200, visit);
    }
    if (collection === "home-visits" && action === "retry") {
      const body = await readBody(request);
      return reply(response, 202, await controller.retryVisit(id, required(body.previousRunId, "previousRunId")));
    }
  }
  throw new RequestError(404, "Route was not found");
}

export function createControllerServer(controller: ShelterController) {
  return createServer(async (request, response) => {
    try {
      await route(controller, request, response);
    } catch (error) {
      if (error instanceof RequestError) {
        reply(response, error.status, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        reply(response, 404, { error: "Record was not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        reply(response, 409, { error: "A different start already used that number" });
      } else if (error instanceof RpcLockConflictError) {
        response.setHeader("Retry-After", "1");
        reply(response, 503, { error: "Record is busy. Retry the request." });
      } else {
        console.error(error);
        reply(response, 502, { error: "Could not complete the request. Check the current state before retrying." });
      }
    }
  });
}
