import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import {
  claimFlowId, claimState, effectiveClaimState, initialClaimAttributes, submittedClaim,
  type Claim, type Decision, type ExpenseClaimFlow,
} from "./expense-claim.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function respond(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const maxBytes = 64 * 1024;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 64 KiB");
    }
    chunks.push(chunk);
  }

  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HttpError(400, `${field} must be a nonempty string`);
  }
  return value.trim();
}

function parseClaim(body: Record<string, unknown>): Claim {
  const claimNumber = requiredString(body.claimNumber, "claimNumber");
  if (claimNumber === "." || claimNumber === "..") {
    throw new HttpError(400, "Claim number is reserved");
  }
  const amountUsd = body.amountUsd;
  if (typeof amountUsd !== "number" || !/^\d+(\.\d{1,2})?$/.test(String(amountUsd))
      || !Number.isSafeInteger(Math.round(amountUsd * 100))) {
    throw new HttpError(400, "amountUsd must be a nonnegative dollar amount with at most two decimal places");
  }
  return {
    claimNumber,
    employee: requiredString(body.employee, "employee"),
    manager: requiredString(body.manager, "manager"),
    amountUsd,
    description: requiredString(body.description, "description"),
  };
}

function parseDecision(body: Record<string, unknown>): Decision {
  const { role, outcome, comment } = body;
  if (role !== "manager" && role !== "financeDirector") {
    throw new HttpError(400, "role must be manager or financeDirector");
  }
  if (outcome !== "approve" && outcome !== "reject") {
    throw new HttpError(400, "outcome must be approve or reject");
  }
  if (comment !== undefined && typeof comment !== "string") {
    throw new HttpError(400, "comment must be a string");
  }
  return { role, actor: requiredString(body.actor, "actor"), outcome, comment };
}

function decodeClaimNumber(encoded: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(encoded);
  } catch {
    throw new HttpError(400, "Invalid claim number encoding");
  }
  return requiredString(decoded, "claimNumber");
}

export function createController(client: Client, flow: ExpenseClaimFlow, financeDirector: string) {
  async function readClaim(flowId: string) {
    const [claim, storedState] = await client.getAttributes(flowId, submittedClaim, claimState);
    if (!claim || !storedState) throw new HttpError(404, "Claim not found");
    const state = effectiveClaimState(claim, storedState);
    const approver = state.status === "awaiting_manager"
      ? { role: "manager", actor: claim.manager }
      : state.status === "awaiting_finance_director"
        ? { role: "financeDirector", actor: claim.financeDirector }
        : null;
    return { ...claim, ...state, approver };
  }

  async function decide(flowId: string, input: Decision, key: string | undefined) {
    const requestId = key
      ? createHash("sha256").update(JSON.stringify([key, input])).digest("hex")
      : randomUUID();
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.invokeRPCWithOptions(flow.decide, flowId, input, { requestId });
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) throw error;
        if (attempt === 7) throw new HttpError(503, "Claim is busy. Retry the decision.");
        await delay(10 * 2 ** attempt);
      }
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method === "POST" && path === "/claims") {
      const claim = parseClaim(await jsonBody(request));
      const flowId = claimFlowId(claim.claimNumber);
      await client.startFlow(flow, flowId, undefined, {
        attributes: initialClaimAttributes(claim, financeDirector),
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      respond(response, 201, await readClaim(flowId));
      return;
    }

    const match = /^\/claims\/([^/]+)(\/decisions)?$/.exec(path);
    if (match?.[1]) {
      const flowId = claimFlowId(decodeClaimNumber(match[1]));
      if (request.method === "GET" && !match[2]) {
        respond(response, 200, await readClaim(flowId));
        return;
      }
      if (request.method === "POST" && match[2]) {
        const input = parseDecision(await jsonBody(request));
        const key = request.headers["idempotency-key"];
        if (Array.isArray(key)) throw new HttpError(400, "Use a single Idempotency-Key header");
        const result = await decide(flowId, input, key);
        respond(response, result.accepted ? 200 : 409, result);
        return;
      }
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof HttpError) {
        respond(response, error.status, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        respond(response, 409, { error: "Claim number already exists" });
      } else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        respond(response, 404, { error: "Claim not found" });
      } else if (error instanceof DexServiceError) {
        console.error(error);
        respond(response, 503, { error: "Dex could not confirm the request. Read the claim state or retry." });
      } else {
        console.error(error);
        respond(response, 500, { error: "Internal server error" });
      }
    });
  });
}
