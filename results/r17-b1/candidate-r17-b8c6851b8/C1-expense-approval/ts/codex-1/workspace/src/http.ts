import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DexServiceError, FlowAlreadyStartedError, FlowNotFoundError, RpcLockConflictError,
} from "@superdurable/dex";
import { InvalidInputError, parseClaim, parseDecision, requireText } from "./claim.js";
import { ForbiddenError, type ExpenseClaimsController } from "./controller.js";

const MAX_BODY_BYTES = 32 * 1024;

function writeJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new InvalidInputError("Request body is too large.");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new InvalidInputError("Request body must be valid JSON.");
  }
}

function claimNumberFromPath(segment: string): string {
  try {
    return requireText(decodeURIComponent(segment), "claim_number");
  } catch (error) {
    if (error instanceof URIError) throw new InvalidInputError("Invalid claim number encoding.");
    throw error;
  }
}

export function createHttpServer(controller: ExpenseClaimsController) {
  return createServer(async (request, response) => {
    try {
      const path = request.url?.split("?", 1)[0] ?? "";
      const match = /^\/claims\/([^/]+)(\/decisions)?$/.exec(path);
      const submit = request.method === "POST" && path === "/claims";
      const read = request.method === "GET" && match && !match[2];
      const decide = request.method === "POST" && match && match[2];
      if (!submit && !read && !decide) {
        writeJson(response, 404, { error: "Route not found." });
        return;
      }

      if (!request.headers["x-actor"]) {
        writeJson(response, 401, { error: "Set the X-Actor header to the caller's identity." });
        return;
      }
      const actor = requireText(request.headers["x-actor"], "X-Actor");

      if (submit) {
        const input = parseClaim(await readJson(request));
        const result = await controller.submitClaim(actor, input);
        response.setHeader("location", `/claims/${encodeURIComponent(result.claim_number)}`);
        writeJson(response, 202, result);
      } else if (match?.[1]) {
        const claimNumber = claimNumberFromPath(match[1]);
        if (read) {
          writeJson(response, 200, await controller.getClaim(actor, claimNumber));
        } else {
          const decision = parseDecision(await readJson(request));
          const header = request.headers["idempotency-key"];
          const key = header === undefined ? undefined : requireText(header, "Idempotency-Key");
          const result = await controller.submitDecision(actor, claimNumber, decision, key);
          writeJson(response, result.accepted ? 200 : result.reason === "forbidden" ? 403 : 409, result);
        }
      }
    } catch (error) {
      if (error instanceof InvalidInputError) {
        writeJson(response, 400, { error: error.message });
      } else if (error instanceof ForbiddenError) {
        writeJson(response, 403, { error: "Caller is not authorized for this claim." });
      } else if (error instanceof FlowAlreadyStartedError) {
        writeJson(response, 409, { error: "Claim number is already in use." });
      } else if (error instanceof FlowNotFoundError) {
        writeJson(response, 404, { error: "Claim not found." });
      } else if (error instanceof RpcLockConflictError) {
        writeJson(response, 503, { accepted: false, reason: "claim_busy" });
      } else if (error instanceof DexServiceError) {
        console.error("Dex request failed", error);
        writeJson(response, 503, { error: "Dex request could not be confirmed. Retry the same request." });
      } else {
        console.error("Claim request failed", error);
        writeJson(response, 500, { error: "Internal error." });
      }
    }
  });
}
