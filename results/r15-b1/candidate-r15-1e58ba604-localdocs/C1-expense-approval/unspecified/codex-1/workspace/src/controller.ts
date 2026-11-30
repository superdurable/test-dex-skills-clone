import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { claimView, initialClaimState, InvalidInputError, parseClaim, parseDecision } from "./claim.js";
import { claimState, payrollPaymentNumber, type DecisionReply, type ExpenseClaimFlow } from "./expense-claim-flow.js";

const bodyLimit = 32 * 1024;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function flowIdFor(claimNumber: string): string {
  return `expense-claim-${digest(claimNumber)}`;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > bodyLimit) {
      request.resume();
      throw new InvalidInputError("JSON body exceeds 32 KiB");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInputError("Expected a valid JSON body");
  }
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  }).end(JSON.stringify(body));
}

function sendDecision(response: ServerResponse, decision: DecisionReply): void {
  send(response, decision.accepted ? 200 : decision.reason === "actor_not_authorized" ? 403 : 409, decision);
}

export function createClaimController(client: Client, flow: ExpenseClaimFlow, financeDirector: string) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const path = request.url?.split("?", 1)[0];
      if (request.method === "GET" && path === "/health") {
        return send(response, 200, { status: "ok" });
      }

      const match = path?.match(/^\/claims\/([^/]+)(\/decisions)?$/);
      const submitting = request.method === "POST" && path === "/claims";
      const reading = request.method === "GET" && match && !match[2];
      const deciding = request.method === "POST" && match && match[2];
      if (!submitting && !reading && !deciding) {
        return send(response, 404, { error: "Route not found" });
      }

      const actor = request.headers["x-actor"];
      if (typeof actor !== "string" || actor.trim() === "" || actor.length > 128) {
        return send(response, 401, { error: "A valid X-Actor header is required" });
      }

      if (submitting) {
        const claim = parseClaim(await readJson(request));
        if (claim.employee !== actor) {
          return send(response, 403, { error: "Only the employee can submit the claim" });
        }
        const flowId = flowIdFor(claim.claim_number);
        const state = initialClaimState(claim, financeDirector, Date.now());
        const runId = await client.startFlow(flow, flowId, undefined, {
          attributes: [InitialAttribute.of(claimState, state)],
          idReusePolicy: IdReusePolicy.DISALLOW,
          requestId: `submit-${digest(claim)}`,
          ignoreAlreadyStarted: true,
        });
        response.setHeader("Location", `/claims/${encodeURIComponent(claim.claim_number)}`);
        return send(response, 201, { claim_number: claim.claim_number, flow_id: flowId, run_id: runId });
      }

      let claimNumber: string;
      try {
        claimNumber = decodeURIComponent(match![1]);
      } catch {
        throw new InvalidInputError("Invalid claim number in URL");
      }
      const flowId = flowIdFor(claimNumber);

      if (reading) {
        const [state, paymentNumber] = await client.getAttributes(flowId, claimState, payrollPaymentNumber);
        if (!state) {
          return send(response, 404, { error: "Claim not found" });
        }
        if (![state.claim.employee, state.claim.manager, state.finance_director].includes(actor)) {
          return send(response, 403, { error: "Actor cannot read this claim" });
        }
        return send(response, 200, claimView(state, paymentNumber, Date.now()));
      }

      const decision = parseDecision(await readJson(request));
      const key = request.headers["idempotency-key"] ?? randomUUID();
      if (typeof key !== "string" || key.trim() === "" || key.length > 128) {
        throw new InvalidInputError("Idempotency-Key must be a nonempty string of at most 128 characters");
      }
      const requestId = `decision-${digest({ key, actor, decision })}`;
      const input = { ...decision, actor, requestId };
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await client.invokeRPCWithOptions(flow.decideClaim, flowId, input, { requestId });
          return sendDecision(response, result);
        } catch (error) {
          if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
            const [state] = await client.getAttributes(flowId, claimState);
            if (!state) {
              return send(response, 404, { error: "Claim not found" });
            }
            if (state.decisionRequestId === requestId && (state.status === "approved" || state.status === "rejected")) {
              return sendDecision(response, { accepted: true, status: state.status });
            }
            return sendDecision(response, { accepted: false, reason: "claim_not_active" });
          }
          if (!(error instanceof RpcLockConflictError)) {
            throw error;
          }
          if (attempt >= 10) {
            return sendDecision(response, { accepted: false, reason: "review_in_progress" });
          }
          await delay(Math.min(250, 10 * 2 ** attempt) + Math.random() * 20);
        }
      }
    } catch (error) {
      if (error instanceof InvalidInputError) {
        return send(response, 400, { error: error.message });
      }
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "Claim number already exists with different details" });
      }
      if (error instanceof FlowNotFoundError) {
        return send(response, 404, { error: "Claim not found" });
      }
      console.error(error);
      if (error instanceof DexServiceError) {
        return send(response, 503, { error: "Dex could not confirm the request. Retry with the same inputs and idempotency key." });
      }
      return send(response, 500, { error: "Internal server error" });
    }
  };
}
