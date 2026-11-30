import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  RpcLockConflictError, type Client,
} from "@superdurable/dex";
import {
  agreementState, agreementStatus, validExportCount, type ParkingAgreement, type ResolveFailure,
} from "./parking-agreement.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function reply(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 4096) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 4 KiB");
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // The same error applies to invalid JSON and valid JSON of the wrong shape.
  }
  throw new HttpError(400, "Expected a JSON object");
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, `${field} must be a positive integer`);
  }
  return value;
}

async function retryLock<T>(invoke: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 6) throw error;
      await delay(20 * 2 ** attempt);
    }
  }
}

function actionRequestId(request: IncomingMessage, operation: string, input: object): string | undefined {
  const key = request.headers["idempotency-key"];
  if (key === undefined) return undefined;
  if (typeof key !== "string" || key.length === 0 || key.length > 128) {
    throw new HttpError(400, "Idempotency-Key must contain 1 to 128 characters");
  }
  return createHash("sha256").update(JSON.stringify([operation, input, key])).digest("hex");
}

export function createController(client: Client, flow: ParkingAgreement) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const match = /^\/agreements\/([^/]+)(?:\/(run-now|skip-next|failures\/(\d+)\/(retry|skip)))?\/?$/
      .exec(new URL(request.url ?? "/", "http://localhost").pathname);
    if (!match) throw new HttpError(404, "Unknown route");

    let agreementId: string;
    try {
      agreementId = decodeURIComponent(match[1]);
    } catch {
      throw new HttpError(400, "Invalid agreement ID encoding");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(agreementId)) {
      throw new HttpError(400, "Agreement ID must be 1 to 128 letters, digits, dots, underscores or hyphens and start with a letter or digit");
    }
    const subroute = match[2];

    if (request.method === "GET" && subroute === undefined) {
      const [state] = await client.getAttributes(agreementId, agreementState);
      reply(response, 200, state ? { agreementId, ...agreementStatus(state) } : { agreementId, status: "initializing" });
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", subroute === undefined ? "GET, POST" : "POST");
      throw new HttpError(405, "Method not allowed");
    }

    const body = await readBody(request);
    if (subroute === undefined) {
      const totalExports = positiveInteger(body.totalExports, "totalExports");
      if (!validExportCount(totalExports, Date.now())) {
        throw new HttpError(400, "Agreement can exceed the supported date range");
      }
      const runId = await client.startFlow(flow, agreementId, { totalExports }, {
        requestId: `start:${totalExports}`,
        ignoreAlreadyStarted: true,
        timeoutMs: 0,
      });
      reply(response, 202, { agreementId, runId, totalExports });
      return;
    }

    if (subroute === "run-now" || subroute === "skip-next") {
      const input = {
        exportNumber: positiveInteger(body.exportNumber, "exportNumber"),
        action: subroute === "run-now" ? "run-now" as const : "skip" as const,
      };
      const requestId = actionRequestId(request, subroute, input);
      const result = await retryLock(() => client.invokeRPCWithOptions(flow.overrideNext, agreementId, input, { requestId }));
      reply(response, result.accepted ? 202 : 409, result);
      return;
    }

    const action = match[4];
    if (action !== "retry" && action !== "skip") throw new HttpError(404, "Unknown action");
    const input: ResolveFailure = {
      exportNumber: positiveInteger(Number(match[3]), "exportNumber"),
      round: positiveInteger(body.round, "round"),
      action,
    };
    const requestId = actionRequestId(request, "resolve-failure", input);
    const result = await retryLock(() => client.invokeRPCWithOptions(flow.resolveFailure, agreementId, input, { requestId }));
    reply(response, result.accepted ? 202 : 409, result);
  }

  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) return reply(response, error.status, { error: error.message });
      if (error instanceof FlowNotActiveOrNotFoundError) {
        return reply(response, 409, { error: "Agreement is closed or does not exist" });
      }
      if (error instanceof FlowNotFoundError) return reply(response, 404, { error: "Agreement not found" });
      if (error instanceof FlowClosingError) return reply(response, 409, { error: "Agreement is closing" });
      if (error instanceof FlowAlreadyStartedError) {
        return reply(response, 409, { error: "Agreement ID is already in use with a different export count" });
      }
      if (error instanceof RpcLockConflictError) return reply(response, 503, { error: "Agreement is busy. Retry the same command." });
      console.error(error);
      reply(response, 500, { error: "Dex request failed. Read agreement state before retrying." });
    });
  });
}
