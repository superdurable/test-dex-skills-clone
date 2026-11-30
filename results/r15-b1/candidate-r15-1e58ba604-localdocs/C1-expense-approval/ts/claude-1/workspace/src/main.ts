import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, StepExecutionId, TimerId, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, Registry, RpcLockConflictError,
  Worker, openBlobCache,
} from "@superdurable/dex";
import {
  AUTO_APPROVAL_LIMIT_USD, ExpenseClaimFlow, awaitingAttr, claimAttr, createPayrollClient, decisionAttr,
  paymentNumberAttr, statusAttr, type Claim, type DecisionRequest,
} from "./flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);

const flow = new ExpenseClaimFlow(createPayrollClient(payrollUrl));
const registry = new Registry([flow]);
const cacheDir = await mkdtemp(join(tmpdir(), "expense-claims-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (e) { await worker.close(); blobCache.close(); throw e; }
const client = new Client(registry, blobCache, { serverAddress });

const flowId = (claimNumber: string) => `expense-claim-${claimNumber}`;

class HttpError extends Error { constructor(readonly status: number, message: string, readonly extra: object = {}) { super(message); } }

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "invalid JSON"); }
}
const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${name} is required`);
  return v.trim();
};

async function getState(claimNumber: string) {
  const [claim, status, awaiting, decision, paymentNumber] = await client.getAttributes(
    flowId(claimNumber), claimAttr, statusAttr, awaitingAttr, decisionAttr, paymentNumberAttr).catch((e) => {
    throw new HttpError(404, `claim ${claimNumber} not found`, { detail: String(e?.message ?? e) });
  });
  if (!claim || !status) throw new HttpError(404, `claim ${claimNumber} not found`);
  const state = status === "decision_recorded" ? (decision?.approve ? "approved" : "rejected") : status;
  return {
    claimNumber, employee: claim.employee, manager: claim.manager, amountUsd: claim.amountUsd, description: claim.description,
    state, // awaiting_manager | awaiting_finance_director | approved | rejected | paid | payment_failed
    awaitingDecisionFrom: awaiting === "manager" ? claim.manager : awaiting === "finance_director" ? "finance director" : null,
    awaitingRole: awaiting || null,
    decision: decision ?? null,
    paymentNumber: paymentNumber ?? null,
  };
}

async function route(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const url = new URL(req.url ?? "/", "http://x");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] !== "claims") throw new HttpError(404, "not found");

  // POST /claims : submit
  if (req.method === "POST" && parts.length === 1) {
    const b = await readBody(req);
    const amount = b.amountUsd;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) throw new HttpError(400, "amountUsd must be a positive number");
    const claim: Claim = {
      claimNumber: str(b.claimNumber, "claimNumber"), employee: str(b.employee, "employee"),
      manager: str(b.manager, "manager"), amountUsd: amount, description: String(b.description ?? ""),
    };
    try {
      await client.startFlow(flow, flowId(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`, ignoreAlreadyStarted: true,
      });
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) throw new HttpError(409, `claim ${claim.claimNumber} already exists`);
      throw e;
    }
    return { status: 201, body: { claimNumber: claim.claimNumber, autoApprovalLimitUsd: AUTO_APPROVAL_LIMIT_USD } };
  }
  // GET /claims/:n : state
  if (req.method === "GET" && parts.length === 2) {
    return { status: 200, body: await getState(parts[1]) };
  }
  // POST /claims/:n/decision : {decidedBy: manager|finance_director, actor, approve, comment?}
  if (req.method === "POST" && parts.length === 3 && parts[2] === "decision") {
    const b = await readBody(req);
    if (b.decidedBy !== "manager" && b.decidedBy !== "finance_director") throw new HttpError(400, "decidedBy must be manager or finance_director");
    if (typeof b.approve !== "boolean") throw new HttpError(400, "approve must be true or false");
    const request: DecisionRequest = {
      decidedBy: b.decidedBy, actor: str(b.actor, "actor"), approve: b.approve,
      comment: typeof b.comment === "string" ? b.comment : undefined,
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const reply = await client.invokeRPC(flow.decideClaim, flowId(parts[1]), request);
        return reply.accepted
          ? { status: 200, body: { accepted: true } }
          : { status: 409, body: { accepted: false, error: "decision not accepted", reason: reply.reason } };
      } catch (e) {
        if (e instanceof RpcLockConflictError) { // a concurrent decision or the escalation holds the lock: retry briefly
          if (attempt < 8) { await new Promise((r) => setTimeout(r, 50 * (attempt + 1))); continue; }
          return { status: 409, body: { accepted: false, error: "decision not accepted", reason: "claim is busy with another decision; check its state" } };
        }
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
          return { status: 409, body: { accepted: false, error: "decision not accepted", reason: "the claim is no longer awaiting a decision" } };
        }
        throw e;
      }
    }
  }
  // POST /claims/:n/skip-manager-deadline : operator/test hook, fires the 3-day manager timer now
  if (req.method === "POST" && parts.length === 3 && parts[2] === "skip-manager-deadline") {
    try {
      await client.skipTimer(flowId(parts[1]), StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
    } catch (e) {
      throw new HttpError(409, `cannot skip: ${(e as Error).message}`);
    }
    return { status: 200, body: { skipped: true } };
  }
  throw new HttpError(404, "not found");
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  route(req).then(
    ({ status, body }) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
    (e) => {
      const status = e instanceof HttpError ? e.status : 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: e?.message ?? String(e), ...(e instanceof HttpError ? e.extra : {}) }));
    });
});
server.listen(port, () => console.log(`controller listening on :${port}`));

let stopping = false;
async function stop() {
  if (stopping) return; stopping = true;
  server.close();
  await worker.close(); await client.close(); blobCache.close();
  await rm(cacheDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", stop); process.on("SIGTERM", stop);
