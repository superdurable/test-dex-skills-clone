import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  LongPollTimeoutError,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import {
  ApplicationFlow,
  animalAttr,
  applicantAttr,
  applicationNumberAttr,
  decidedByAttr,
  decisionReasonAttr,
  initialAttributes,
  stage,
  stoppedVisitNumberAttr,
  visitNumberAttr,
  visitResultAttr,
  type ApplicationInput,
  type DecisionInput,
} from "./application-flow.js";
import type { AppConfig } from "./config.js";
import {
  HomeVisitFlow,
  visitAnimalAttr,
  visitApplicantAttr,
  visitApplicationNumber,
  visitStartOptions,
  visitStatus,
  type VisitInput,
} from "./home-visit-flow.js";

class HttpError extends Error {
  public constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Retries an RPC that a short-lived lock held by the Flow refused. */
async function withLockRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 12) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** Math.min(attempt, 5)));
    }
  }
}

/** Waits (bounded) for a Flow to close; false when it is still open. */
async function waitClosed(client: Client, flowId: string, timeoutMs: number): Promise<boolean> {
  try {
    await client.waitForFlow(flowId, timeoutMs);
    return true;
  } catch (error) {
    if (error instanceof LongPollTimeoutError) return false;
    throw error;
  }
}

export class AdoptionController {
  public constructor(
    private readonly client: Client,
    private readonly applications: ApplicationFlow,
    private readonly visits: HomeVisitFlow,
    private readonly config: AppConfig,
  ) {}

  /** Starts an application (idempotent per application number). */
  public async submitApplication(input: ApplicationInput) {
    for (const field of ["applicationNumber", "applicant", "animal"] as const) {
      if (typeof input?.[field] !== "string" || input[field] === "") {
        throw new HttpError(400, `${field} is required`);
      }
    }
    try {
      await this.client.startFlow(this.applications, input.applicationNumber, input, {
        requestId: `submit-${input.applicationNumber}`,
        ignoreAlreadyStarted: true,
        attributes: initialAttributes(input),
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new HttpError(409, `application ${input.applicationNumber} already exists`);
      }
      throw error;
    }
    return this.getApplication(input.applicationNumber);
  }

  /** The state staff see: stage, visit, decision, and the stopped visit number after a withdrawal. */
  public async getApplication(applicationNumber: string) {
    let info;
    try {
      info = await this.client.describeFlow(applicationNumber);
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) throw new HttpError(404, "unknown application");
      throw error;
    }
    const [number, applicant, animal, state, visitNumber, visitResult, reason, decidedBy, stoppedVisitNumber] =
      await this.client.getAttributes(
        applicationNumber,
        applicationNumberAttr,
        applicantAttr,
        animalAttr,
        stage,
        visitNumberAttr,
        visitResultAttr,
        decisionReasonAttr,
        decidedByAttr,
        stoppedVisitNumberAttr,
      );
    return {
      applicationNumber: number ?? applicationNumber,
      applicant,
      animal,
      state: state ?? "awaiting_visit",
      visitNumber,
      visitResult,
      decisionReason: reason,
      decidedBy,
      stoppedVisitNumber,
      processStatus: info.status,
    };
  }

  /** The applicant withdraws. Returns once the withdrawal has been fully handled (or is too late). */
  public async withdraw(applicationNumber: string, reason?: string) {
    let outcome: string;
    try {
      outcome = await withLockRetry(() =>
        this.client.invokeRPC(this.applications.withdraw, applicationNumber, { reason }),
      );
    } catch (error) {
      // A closed application has been decided already: nothing changes.
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        outcome = "closed";
      } else {
        throw error;
      }
    }
    if (outcome === "withdrawn") await waitClosed(this.client, applicationNumber, 90_000);
    return { outcome, application: await this.getApplication(applicationNumber) };
  }

  /** The adoption counselor approves or declines. */
  public async decide(applicationNumber: string, input: DecisionInput) {
    if (input?.decision !== "approve" && input?.decision !== "decline") {
      throw new HttpError(400, 'decision must be "approve" or "decline"');
    }
    let outcome: string;
    try {
      outcome = await withLockRetry(() => this.client.invokeRPC(this.applications.decide, applicationNumber, input));
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        outcome = "closed";
      } else {
        throw error;
      }
    }
    if (outcome === "approved" || outcome === "declined") await waitClosed(this.client, applicationNumber, 30_000);
    return { outcome, application: await this.getApplication(applicationNumber) };
  }

  /** Starts (or retries after the previous run ended) a home visit directly, as partner shelters do. */
  public async startVisit(input: VisitInput) {
    if (typeof input?.visitNumber !== "string" || input.visitNumber === "") {
      throw new HttpError(400, "visitNumber is required");
    }
    try {
      await this.client.startFlow(this.visits, input.visitNumber, input, visitStartOptions(this.config));
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) {
        throw new HttpError(409, `visit ${input.visitNumber} is already running`);
      }
      throw error;
    }
    return this.getVisit(input.visitNumber);
  }

  public async getVisit(visitNumber: string) {
    let info;
    try {
      info = await this.client.describeFlow(visitNumber);
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) throw new HttpError(404, "unknown visit");
      throw error;
    }
    const [status, applicationNumber, applicant, animal] = await this.client.getAttributes(
      visitNumber,
      visitStatus,
      visitApplicationNumber,
      visitApplicantAttr,
      visitAnimalAttr,
    );
    return {
      visitNumber,
      status: status ?? "booking",
      applicationNumber,
      applicant,
      animal,
      processStatus: info.status,
      runId: info.runId,
    };
  }

  /** Stops a visit by its visit number so that no visitor is sent. */
  public async stopVisit(visitNumber: string, reason?: string) {
    let outcome: string;
    try {
      outcome = await withLockRetry(() => this.client.invokeRPC(this.visits.stopVisit, visitNumber, { reason }));
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        outcome = "finished";
      } else {
        throw error;
      }
    }
    if (outcome === "stopping") await waitClosed(this.client, visitNumber, 30_000);
    return { outcome, visit: await this.getVisit(visitNumber) };
  }
}

function readBody(request: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new HttpError(400, "invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

/** Minimal JSON-over-HTTP controller. No UI. */
export function createController(controller: AdoptionController): Server {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const method = request.method ?? "GET";
      const [root, id, action] = parts;
      if (root === "applications") {
        if (method === "POST" && parts.length === 1) return send(response, 201, await controller.submitApplication(await readBody(request)));
        if (method === "GET" && parts.length === 2) return send(response, 200, await controller.getApplication(id));
        if (method === "POST" && action === "withdraw") {
          const body = await readBody(request);
          return send(response, 200, await controller.withdraw(id, body.reason));
        }
        if (method === "POST" && action === "decision") return send(response, 200, await controller.decide(id, await readBody(request)));
      } else if (root === "visits") {
        if (method === "POST" && parts.length === 1) return send(response, 201, await controller.startVisit(await readBody(request)));
        if (method === "GET" && parts.length === 2) return send(response, 200, await controller.getVisit(id));
        if (method === "POST" && action === "stop") {
          const body = await readBody(request);
          return send(response, 200, await controller.stopVisit(id, body.reason));
        }
      }
      send(response, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      console.error(error);
      send(response, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}
