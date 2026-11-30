import { randomUUID } from "node:crypto";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, RpcLockConflictError,
} from "@superdurable/dex";
import { AdoptionFlow, applicationState, claimedVisitRun, startApplication } from "./adoption.js";
import {
  applicationFlowId, InputError, parseApplication, parseDecision, parseVisit, requiredText,
  stableKey, visitFlowId,
} from "./domain.js";
import { HomeVisitFlow, startVisit, visitState } from "./home-visit.js";

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 16_384) throw new InputError("Request body exceeds 16 KiB");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InputError("Expected a JSON request body");
  }
}

function send(response: ServerResponse, status: number, data: object) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

async function admit(action: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || attempt === 14) throw error;
      await delay(Math.min(10 * (attempt + 1), 100));
    }
  }
}

function rejectedByClose(error: unknown): boolean {
  return error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError;
}

function requestKey(request: IncomingMessage): string {
  const supplied = request.headers["idempotency-key"];
  return supplied === undefined ? randomUUID() : requiredText(supplied, "Idempotency-Key");
}

export function createController(client: Client, applications: AdoptionFlow, visits: HomeVisitFlow) {
  async function handle(request: IncomingMessage, response: ServerResponse) {
    try {
      const path = (request.url ?? "/").split("?")[0];
      const [, collection, rawNumber, action, ...extra] = path.split("/");
      const method = request.method;
      if (method === "GET" && path === "/health") {
        return send(response, 200, { status: "ready" });
      }
      if (method === "POST" && path === "/applications") {
        const application = parseApplication(await body(request));
        const runId = await startApplication(client, applications, application);
        return send(response, 202, { applicationNumber: application.applicationNumber, runId });
      }
      if (method === "POST" && path === "/visits") {
        const visit = parseVisit(await body(request));
        const runId = await startVisit(client, visits, visit, `visit:${stableKey([visit])}`);
        return send(response, 202, { visitNumber: visit.visitNumber, runId });
      }
      if (!rawNumber || extra.length) return send(response, 404, { error: "Unknown route" });
      const number = requiredText(decodeURIComponent(rawNumber), "number");

      if (collection === "applications") {
        const flowId = applicationFlowId(number);
        if (method === "GET" && action === undefined) {
          const info = await client.describeFlow(flowId);
          const [state, visitRunId] = await client.getAttributes(flowId, applicationState, claimedVisitRun);
          return send(response, 200, { ...state, visitRunId, runId: info.runId, flowStatus: info.status });
        }
        if (method === "POST" && (action === "decision" || action === "withdraw")) {
          const decision = action === "decision" ? parseDecision(await body(request)) : undefined;
          const requestId = `${action}:${stableKey([requestKey(request), decision])}`;
          try {
            const accepted = await admit(() => decision
              ? client.invokeRPCWithOptions(applications.submitDecision, flowId, decision, { requestId })
              : client.invokeRPCWithOptions(applications.withdraw, flowId, { requestId }));
            return send(response, 200, { accepted });
          } catch (error) {
            if (!rejectedByClose(error)) throw error;
            const [state] = await client.getAttributes(flowId, applicationState);
            return send(response, 200, {
              accepted: action === "withdraw" && state?.status === "withdrawn",
            });
          }
        }
      }

      if (collection === "visits") {
        const flowId = visitFlowId(number);
        if (method === "GET" && action === undefined) {
          const before = await client.describeFlow(flowId);
          const [state] = await client.getAttributes(flowId, visitState);
          const info = await client.describeFlow(flowId);
          const snapshot = before.runId === info.runId
            ? state
            : await client.invokeRPC(visits.readVisit, flowId, info.runId);
          return send(response, 200, { ...snapshot, runId: info.runId, flowStatus: info.status });
        }
        if (method === "POST" && action === "retry") {
          const info = await client.describeFlow(flowId);
          const state = await client.invokeRPC(visits.readVisit, flowId, info.runId);
          const runId = await startVisit(
            client, visits, state.visit, `retry:${stableKey([requestKey(request)])}`, true,
          );
          return send(response, 202, { visitNumber: number, runId });
        }
        if (method === "POST" && action === "stop") {
          const info = await client.describeFlow(flowId);
          if (info.status !== "running") return send(response, 200, { accepted: false });
          try {
            const requestId = `staff-stop:${stableKey([requestKey(request)])}`;
            const accepted = await admit(() => client.invokeRPCWithOptions(
              visits.stopVisit, flowId, "staff", { requestId }, info.runId,
            ));
            return send(response, 200, { accepted });
          } catch (error) {
            if (!rejectedByClose(error)) throw error;
            return send(response, 200, { accepted: false });
          }
        }
      }

      return send(response, 404, { error: "Unknown route" });
    } catch (error) {
      if (error instanceof InputError || error instanceof URIError) {
        return send(response, 400, { error: error.message });
      }
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "No such application or visit" });
      }
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "The number is already in use for this operation" });
      }
      if (error instanceof DexServiceError) {
        console.error(error);
        return send(response, 503, { error: "Dex could not complete this request. Try again." });
      }
      console.error(error);
      return send(response, 500, { error: "Internal error" });
    }
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      console.error(error);
      response.destroy();
    });
  });
}
