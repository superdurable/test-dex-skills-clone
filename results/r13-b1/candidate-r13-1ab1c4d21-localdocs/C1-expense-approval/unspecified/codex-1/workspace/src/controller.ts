import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import { claimFlowId, claimView, digest, type Claim, type Decision } from "./claim.js";
import {
  claimState,
  initialClaimAttribute,
  recordedDecisionReply,
  type DecisionCommand,
  type ExpenseClaimFlow,
} from "./expense-claim.js";

class HttpError extends Error {
  public constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new HttpError(415, "unsupported_media_type", "Use application/json.");
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 32 * 1024) {
      request.resume();
      throw new HttpError(413, "body_too_large", "Use at most 32 KiB of JSON.");
    }
    chunks.push(bytes);
  }

  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Provide a JSON object.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "invalid_json", "Provide a JSON object.");
  }
  return value as Record<string, unknown>;
}

function textField(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > maxLength) {
    throw new HttpError(400, "invalid_input", `${field} must be a nonempty string of at most ${maxLength} characters.`);
  }
  return value;
}

function parseClaim(data: Record<string, unknown>): Claim {
  const { amount_usd } = data;
  const cents = typeof amount_usd === "number" ? Math.round(amount_usd * 100) : NaN;
  if (!Number.isSafeInteger(cents) || cents <= 0 || amount_usd !== cents / 100) {
    throw new HttpError(400, "invalid_input", "amount_usd must be positive and expressed in whole cents.");
  }
  return {
    claim_number: textField(data.claim_number, "claim_number", 128),
    employee: textField(data.employee, "employee", 256),
    manager: textField(data.manager, "manager", 256),
    amount_usd: cents / 100,
    description: textField(data.description, "description", 4000),
  };
}

function parseDecision(data: Record<string, unknown>): Decision {
  const { role, outcome, comment } = data;
  if (role !== "manager" && role !== "finance_director") {
    throw new HttpError(400, "invalid_input", "role must be manager or finance_director.");
  }
  if (outcome !== "approve" && outcome !== "reject") {
    throw new HttpError(400, "invalid_input", "outcome must be approve or reject.");
  }
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 4000)) {
    throw new HttpError(400, "invalid_input", "comment must be a string of at most 4000 characters.");
  }
  return {
    role,
    actor: textField(data.actor, "actor", 256),
    outcome,
    ...(comment === undefined ? {} : { comment }),
  };
}

function decodeClaimNumber(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "invalid_input", "Invalid claim number encoding.");
  }
  return textField(decoded, "claim_number", 128);
}

async function readClaim(client: Client, flowId: string) {
  const [state] = await client.getAttributes(flowId, claimState);
  if (!state) throw new Error("Expense claim Attribute is missing");
  return state;
}

async function submitClaim(client: Client, flow: ExpenseClaimFlow, claim: Claim) {
  const flowId = claimFlowId(claim.claim_number);
  const runId = await client.startFlow(flow, flowId, undefined, {
    attributes: [initialClaimAttribute(claim)],
    idReusePolicy: IdReusePolicy.DISALLOW,
    requestId: `submit-${digest(claim)}`,
    ignoreAlreadyStarted: true,
  });
  return { claim_number: claim.claim_number, flow_id: flowId, run_id: runId };
}

async function decideClaim(
  client: Client,
  flow: ExpenseClaimFlow,
  flowId: string,
  command: DecisionCommand,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.invokeRPCWithOptions(flow.decide, flowId, command, {
        requestId: command.operation_id,
      });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const state = await readClaim(client, flowId);
        return recordedDecisionReply(state, command.operation_id);
      }
      if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
      await delay(Math.min(250, 15 * 2 ** attempt));
    }
  }
}

export function createController(client: Client, flow: ExpenseClaimFlow) {
  return createServer(async (request, response) => {
    try {
      const path = request.url?.split("?")[0];
      if (request.method === "POST" && path === "/claims") {
        const claim = parseClaim(await readObject(request));
        send(response, 201, await submitClaim(client, flow, claim));
        return;
      }

      const route = path?.match(/^\/claims\/([^/]+)(\/decisions)?$/);
      if (route?.[1]) {
        const flowId = claimFlowId(decodeClaimNumber(route[1]));
        if (request.method === "GET" && !route[2]) {
          send(response, 200, claimView(await readClaim(client, flowId)));
          return;
        }
        if (request.method === "POST" && route[2]) {
          const decision = parseDecision(await readObject(request));
          const suppliedKey = request.headers["idempotency-key"];
          const key = suppliedKey === undefined
            ? randomUUID()
            : textField(suppliedKey, "Idempotency-Key", 256);
          const operation_id = `decide-${digest([key, decision])}`;
          const result = await decideClaim(client, flow, flowId, { ...decision, operation_id });
          send(response, result.accepted ? 200 : 409, result);
          return;
        }
      }
      throw new HttpError(404, "route_not_found", "Unknown route.");
    } catch (error) {
      if (error instanceof HttpError) {
        send(response, error.status, { error: error.code, message: error.message });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "claim_not_found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "claim_number_already_used" });
      } else if (error instanceof RpcLockConflictError) {
        response.setHeader("Retry-After", "1");
        send(response, 503, { accepted: false, reason: "claim_busy" });
      } else if (error instanceof DexServiceError) {
        console.error("Dex request failed", { operation: error.operation, code: error.code });
        send(response, 503, { error: "dex_unavailable" });
      } else {
        console.error("Controller request failed", error);
        send(response, 500, { error: "internal_error" });
      }
    }
  });
}
