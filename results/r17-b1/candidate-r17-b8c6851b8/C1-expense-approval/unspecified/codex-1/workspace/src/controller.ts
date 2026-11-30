import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { InvalidInput, claimId, claimView, digest, parseClaim, parseDecision, requiredText } from "./claims.js";
import type { Decision } from "./claims.js";
import { ExpenseClaimFlow, payment, review, submission } from "./expense-flow.js";

export function createController(client: Client, flow: ExpenseClaimFlow, financeDirector: string) {
  async function readClaim(flowId: string) {
    const [claim, currentReview, receipt] = await client.getAttributes(flowId, submission, review, payment);
    if (!claim) {
      throw new Error("Claim submission attribute is missing");
    }
    return claimView(claim, currentReview, receipt);
  }

  async function decide(flowId: string, decision: Decision, requestId: string) {
    for (const backoff of [25, 50, 100, 200]) {
      try {
        return await client.invokeRPCWithOptions(flow.decide, flowId, decision, { requestId });
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) {
          throw error;
        }
        await delay(backoff);
      }
    }
    return client.invokeRPCWithOptions(flow.decide, flowId, decision, { requestId });
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const path = request.url?.split("?")[0] ?? "";
    if (path === "/claims" && request.method === "POST") {
      const claim = parseClaim(await readJson(request));
      const flowId = claimId(claim.claim_number);
      const runId = await client.startFlow(flow, flowId, undefined, {
        attributes: [InitialAttribute.of(submission, { ...claim, submittedAtMs: Date.now(), financeDirector })],
        configOverride: { stepDurability: "sync" },
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: `submit-${digest(JSON.stringify(claim))}`,
        ignoreAlreadyStarted: true,
      });
      send(response, 202, { claim_number: claim.claim_number, flow_id: flowId, run_id: runId }, {
        Location: `/claims/${encodeURIComponent(claim.claim_number)}`,
      });
      return;
    }

    const match = /^\/claims\/([^/]+)(\/decision)?$/.exec(path);
    if (match) {
      const flowId = claimId(requiredText(decodeURIComponent(match[1]), "claim_number"));
      if (!match[2] && request.method === "GET") {
        send(response, 200, await readClaim(flowId));
        return;
      }
      if (match[2] && request.method === "POST") {
        const decision = parseDecision(await readJson(request));
        const key = request.headers["idempotency-key"] ?? randomUUID();
        const requestId = `decide-${digest(JSON.stringify([requiredText(key, "Idempotency-Key"), decision]))}`;
        try {
          const outcome = await decide(flowId, decision, requestId);
          send(response, outcome.accepted ? 200 : outcome.reason === "wrong_actor" ? 403 : 409, outcome);
        } catch (error) {
          if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
            throw error;
          }
          const current = await readClaim(flowId);
          if (current.awaiting !== null) {
            throw error;
          }
          send(response, 409, { accepted: false, reason: "already_decided" });
        }
        return;
      }
    }

    send(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof InvalidInput || error instanceof URIError) {
        send(response, 400, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Claim not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "Claim number already exists" });
      } else if (error instanceof RpcLockConflictError) {
        send(response, 503, { error: "Claim busy. Retry the decision." }, { "Retry-After": "1" });
      } else {
        console.error(error);
        if (error instanceof DexServiceError) {
          send(response, 503, { error: "Dex request outcome unavailable" }, { "Retry-After": "1" });
        } else {
          send(response, 500, { error: "Internal error" });
        }
      }
    });
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 32_768) {
      request.resume();
      throw new InvalidInput("JSON request exceeds 32768 bytes");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("Expected a valid JSON request body");
  }
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}
