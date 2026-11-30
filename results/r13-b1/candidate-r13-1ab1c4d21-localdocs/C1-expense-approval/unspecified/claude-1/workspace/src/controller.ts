import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  FlowClosingError,
  RpcLockConflictError,
  StepExecutionId,
  TimerId,
  type Client,
} from "@superdurable/dex";
import {
  MANAGER_DEADLINE_TIMER_ID,
  claimState,
  type Claim,
  type DecisionReply,
  type DecisionRequest,
  type ExpenseClaimFlow,
} from "./expense-claim-flow.js";

/**
 * Minimal HTTP controller (no UI).
 *   POST /claims                         submit a claim
 *   GET  /claims/:claimNumber            read current state
 *   POST /claims/:claimNumber/decisions  manager / finance director approve or reject
 *   POST /claims/:claimNumber/escalate   skip the manager's 3-day wait (operator/test action)
 */
export function createController(client: Client, flow: ExpenseClaimFlow): Server {
  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "claims") return send(res, 404, { error: "not found" });

    if (req.method === "POST" && parts.length === 1) {
      const claim = parseClaim(await readJson(req));
      if (typeof claim === "string") return send(res, 400, { error: claim });
      try {
        // Flow ID = claim number; a repeated submission of the same claim attaches to the first.
        await client.startFlow(flow, claim.claimNumber, claim, {
          requestId: `submit-${claim.claimNumber}`,
          ignoreAlreadyStarted: true,
        });
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) {
          return send(res, 409, { error: `claim ${claim.claimNumber} already exists` });
        }
        throw error;
      }
      return send(res, 202, { claimNumber: claim.claimNumber });
    }

    const claimNumber = parts[1];
    if (claimNumber === undefined) return send(res, 404, { error: "not found" });

    if (req.method === "GET" && parts.length === 2) {
      const state = await readState(claimNumber);
      return state === undefined ? send(res, 404, { error: "claim not found" }) : send(res, 200, state);
    }

    if (req.method === "POST" && parts[2] === "decisions") {
      const body = (await readJson(req)) as Partial<DecisionRequest> & { decision?: string };
      const outcome = body.outcome ?? (body.decision === "approve" ? "approved" : body.decision === "reject" ? "rejected" : undefined);
      if ((body.role !== "manager" && body.role !== "finance_director") || typeof body.decider !== "string" ||
          (outcome !== "approved" && outcome !== "rejected")) {
        return send(res, 400, { error: "need role (manager|finance_director), decider, outcome (approved|rejected)" });
      }
      const request: DecisionRequest = {
        role: body.role, decider: body.decider, outcome,
        ...(typeof body.comment === "string" ? { comment: body.comment } : {}),
      };
      let reply: DecisionReply;
      try {
        reply = await invokeWithLockRetry(claimNumber, request);
      } catch (error) {
        if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
          const state = await readState(claimNumber);
          if (state === undefined) return send(res, 404, { error: "claim not found" });
          return send(res, 409, { accepted: false, reason: `claim is already ${state.status}`, state });
        }
        if (error instanceof FlowClosingError) {
          return send(res, 409, { accepted: false, reason: "claim is closing; decision not accepted" });
        }
        if (error instanceof RpcLockConflictError) {
          return send(res, 503, { error: "claim is busy, retry" });
        }
        throw error;
      }
      return send(res, reply.accepted ? 200 : 409, reply);
    }

    if (req.method === "POST" && parts[2] === "escalate") {
      await client.skipTimer(claimNumber, StepExecutionId.of("ManagerDeadline"), TimerId.byConditionId(MANAGER_DEADLINE_TIMER_ID));
      return send(res, 202, { claimNumber });
    }
    return send(res, 404, { error: "not found" });
  }

  async function invokeWithLockRetry(claimNumber: string, request: DecisionRequest): Promise<DecisionReply> {
    // A new request ID per call is fine: a lock conflict records nothing. Retry only conflicts.
    for (let attempt = 0; ; attempt++) {
      try {
        return await client.invokeRPC(flow.decideClaim, claimNumber, request);
      } catch (error) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 20) throw error;
        await new Promise((r) => setTimeout(r, 50 + attempt * 50));
      }
    }
  }

  async function readState(claimNumber: string) {
    try {
      const [state] = await client.getAttributes(claimNumber, claimState);
      return state;
    } catch (error) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw error;
    }
  }
}

function parseClaim(body: unknown): Claim | string {
  const c = body as Partial<Claim>;
  if (typeof c?.claimNumber !== "string" || c.claimNumber === "") return "claimNumber is required";
  if (typeof c.employee !== "string" || c.employee === "") return "employee is required";
  if (typeof c.manager !== "string" || c.manager === "") return "manager is required";
  if (typeof c.amountUsd !== "number" || !(c.amountUsd > 0)) return "amountUsd must be a positive number";
  if (typeof c.description !== "string") return "description is required";
  return { claimNumber: c.claimNumber, employee: c.employee, manager: c.manager, amountUsd: c.amountUsd, description: c.description };
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? {} : JSON.parse(text);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
