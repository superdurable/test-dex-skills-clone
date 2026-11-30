import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { InvalidInput, parseClaim, parseDecision, requiredReviewer } from "./claim.js";
import type { Decision } from "./claim.js";
import { claimData, claimReview, payrollPaymentNumber } from "./expense-claim-flow.js";
import type { ExpenseClaimFlow } from "./expense-claim-flow.js";

const MAX_BODY_BYTES = 32 * 1024;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function expenseFlowId(claimNumber: string): string {
  return `expense-claim-${digest(claimNumber)}`;
}

function send(response: ServerResponse, code: number, value: unknown): void {
  response.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      request.resume();
      throw new InvalidInput("Request body exceeds 32 KiB");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("Request body must be valid JSON");
  }
}

function decodeClaimNumber(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new InvalidInput("Invalid encoding in claim number");
  }
}

export function createController(client: Client, flow: ExpenseClaimFlow) {
  async function readClaim(flowId: string) {
    const [claim, review, payment] = await client.getAttributes(
      flowId, claimData, claimReview, payrollPaymentNumber,
    );
    if (!claim || !review) throw new Error("Claim is missing its initial state");
    const required = requiredReviewer(review, Date.now());
    const effectiveStatus = required === "finance_director" ? "pending_finance_director" : review.status;
    return {
      ...claim,
      status: payment ? "paid" : effectiveStatus,
      required_role: required ?? null,
      required_reviewer: required === "manager" ? claim.manager : required ?? null,
      manager_deadline: review.status === "pending_manager"
        ? new Date(review.deadlineMs).toISOString()
        : null,
      decision: "decision" in review ? review.decision ?? null : null,
      payment_number: payment ?? null,
    };
  }

  async function decide(flowId: string, decision: Decision, key: string) {
    const requestId = `decide-${digest([key, decision])}`;
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.invokeRPCWithOptions(flow.decide, flowId, decision, { requestId });
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const state = await readClaim(flowId);
          if (!state.required_role) return { accepted: false, reason: "already_decided" };
          throw error;
        }
        if (!(error instanceof RpcLockConflictError) || attempt >= 20) throw error;
        const backoff = Math.min(250, 10 * 2 ** attempt);
        await delay(backoff + Math.random() * backoff);
      }
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "").split("?", 1)[0];
    if (request.method === "POST" && path === "/claims") {
      const claim = parseClaim(await readJson(request));
      const flowId = expenseFlowId(claim.claim_number);
      const runId = await client.startFlow(flow, flowId, undefined, {
        attributes: flow.initialAttributes(claim, Date.now()),
        configOverride: { stepDurability: "sync" },
        idReusePolicy: IdReusePolicy.DISALLOW,
        ignoreAlreadyStarted: true,
        requestId: `submit-${digest(claim)}`,
      });
      send(response, 201, { claim_number: claim.claim_number, flow_id: flowId, run_id: runId });
      return;
    }

    const match = /^\/claims\/([^/]+)(\/decisions)?$/.exec(path);
    if (match) {
      const flowId = expenseFlowId(decodeClaimNumber(match[1]));
      if (request.method === "GET" && !match[2]) {
        send(response, 200, await readClaim(flowId));
        return;
      }
      if (request.method === "POST" && match[2]) {
        const decision = parseDecision(await readJson(request));
        const key = request.headers["idempotency-key"] ?? randomUUID();
        if (typeof key !== "string" || key.trim() === "" || key.length > 256) {
          throw new InvalidInput("Idempotency-Key must be a nonempty string up to 256 characters");
        }
        const result = await decide(flowId, decision, key);
        send(response, result.accepted ? 200 : 409, result);
        return;
      }
    }
    send(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof InvalidInput) {
        send(response, 400, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Claim not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "Claim number already exists" });
      } else {
        console.error("Controller error", error);
        const temporary = error instanceof DexServiceError;
        const message = temporary ? "Dex operation unavailable. Retry the same request." : "Internal server error";
        send(response, temporary ? 503 : 500, { error: message });
      }
    });
  });
}
