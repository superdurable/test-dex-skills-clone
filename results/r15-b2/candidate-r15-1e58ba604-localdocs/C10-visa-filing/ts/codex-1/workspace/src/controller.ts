import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AttributeMatch, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, LongPollTimeoutError,
  RequestTimeoutError, RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import { parseApplication, parsePickup } from "./services.js";
import {
  applicant, applicationState, isTerminal, revision, submittedCase, visaStartOptions,
  type Application, type VisaApplicationFlow,
} from "./visa-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const flowIdFor = (applicationNumber: string) => `visa-${digest(applicationNumber)}`;

async function parseBody<T>(request: IncomingMessage, parse: (value: unknown) => T): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 128 * 1024) throw new HttpError(413, "Request body exceeds 128 KiB");
    chunks.push(bytes);
  }

  try {
    return parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch (error) {
    if (error instanceof SyntaxError) throw new HttpError(400, "Expected a JSON body");
    if (error instanceof TypeError) throw new HttpError(400, error.message);
    throw error;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export class VisaController {
  constructor(private readonly client: Client, private readonly flow: VisaApplicationFlow) {}

  private async start(application: Application) {
    const flowId = flowIdFor(application.applicationNumber);
    const runId = await this.client.startFlow(this.flow, flowId, application, {
      ...visaStartOptions(application),
      idReusePolicy: IdReusePolicy.DISALLOW,
      requestId: digest(JSON.stringify(application)),
      ignoreAlreadyStarted: true,
    });
    return { applicationNumber: application.applicationNumber, flowId, runId };
  }

  private async read(flowId: string) {
    const [identity, state, version, caseNumber] = await this.client.getAttributes(
      flowId, applicant, applicationState, revision, submittedCase,
    );
    if (!identity || !state || version === undefined) throw new Error("Visa state is missing");
    return {
      version,
      snapshot: { applicationNumber: identity.applicationNumber, ...state, caseNumber },
    };
  }

  private async selectPickup(flowId: string, slot: string) {
    try {
      const result = await this.client.invokeRPC(this.flow.selectPickup, flowId, slot);
      if (result === "selected") return { pickupSlot: slot };
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
      const { snapshot } = await this.read(flowId);
      if (snapshot.status === "completed" && snapshot.pickupSlot === slot) return { pickupSlot: slot };
    }
    throw new HttpError(409, "This application is not accepting that pickup selection");
  }

  private async watch(flowId: string, response: ServerResponse): Promise<void> {
    let current = await this.read(flowId);
    if (response.destroyed) return;

    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });

    function sendState() {
      response.write(`id: ${current.version}\nevent: state\ndata: ${JSON.stringify(current.snapshot)}\n\n`);
    }

    sendState();
    while (!response.destroyed && !isTerminal(current.snapshot)) {
      let closed = false;
      try {
        await this.client.waitForAttributeMatch(flowId, revision, AttributeMatch.notEqualTo(current.version), {
          requestTimeoutMs: 15_000,
        });
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          closed = true;
        } else if (!(error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError)) {
          throw error;
        }
      }
      if (response.destroyed) return;

      const next = await this.read(flowId);
      if (next.version !== current.version) {
        current = next;
        sendState();
      } else {
        response.write(": keepalive\n\n");
      }
      if (closed) break;
    }
    response.end();
  }

  createServer() {
    return createServer((request, response) => {
      this.route(request, response).catch((error: unknown) => {
        if (response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        if (error instanceof HttpError) {
          sendJson(response, error.status, { error: error.message });
        } else if (error instanceof FlowNotFoundError) {
          sendJson(response, 404, { error: "Application not found" });
        } else if (error instanceof FlowAlreadyStartedError) {
          sendJson(response, 409, { error: "Application number already used with different input" });
        } else if (error instanceof RpcLockConflictError || error instanceof DexServiceError) {
          response.setHeader("Retry-After", "1");
          sendJson(response, 503, { error: "Dex operation temporarily unavailable. Retry the same request." });
        } else {
          console.error("Controller request failed", error instanceof Error ? error.name : "UnknownError");
          sendJson(response, 500, { error: "Internal error" });
        }
      });
    });
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "").split("?", 1)[0] ?? "";
    if (request.method === "POST" && path === "/applications") {
      sendJson(response, 202, await this.start(await parseBody(request, parseApplication)));
      return;
    }

    const match = /^\/applications\/([^/]+)(?:\/(pickup|events))?$/.exec(path);
    if (!match?.[1]) throw new HttpError(404, "Route not found");
    let applicationNumber: string;
    try {
      applicationNumber = decodeURIComponent(match[1]);
    } catch {
      throw new HttpError(400, "Invalid application number");
    }
    const flowId = flowIdFor(applicationNumber);

    if (request.method === "GET" && match[2] === undefined) {
      sendJson(response, 200, (await this.read(flowId)).snapshot);
    } else if (request.method === "GET" && match[2] === "events") {
      await this.watch(flowId, response);
    } else if (request.method === "POST" && match[2] === "pickup") {
      sendJson(response, 200, await this.selectPickup(flowId, await parseBody(request, parsePickup)));
    } else {
      throw new HttpError(405, "Method not allowed");
    }
  }
}
