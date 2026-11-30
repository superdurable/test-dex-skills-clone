import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError,
  RpcLockConflictError, StepExecutionId, TimerId, Registry, Worker, openBlobCache, IdReusePolicy,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow, MANAGER_TIMER_ID, claimState, httpPayrollClient,
  type DecisionRequest, type DecisionOutcome,
} from "./expense-claim-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");

const flow = new ExpenseClaimFlow(httpPayrollClient(payrollUrl));
const registry = new Registry([flow]);
const cacheDir = await mkdtemp(join(tmpdir(), "expense-claims-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (e) {
  await worker.close();
  blobCache.close();
  throw e;
}
const client = new Client(registry, blobCache, { serverAddress });

const flowIdOf = (claimNumber: string) => `expense-claim-${claimNumber}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "invalid JSON body"); }
}

async function getClaim(claimNumber: string) {
  try {
    const [state] = await client.getAttributes(flowIdOf(claimNumber), claimState);
    if (!state) throw new HttpError(404, "claim not found");
    return state;
  } catch (e) {
    if (e instanceof FlowNotFoundError) throw new HttpError(404, "claim not found");
    throw e;
  }
}

async function submitDecision(claimNumber: string, request: DecisionRequest): Promise<DecisionOutcome> {
  const flowId = flowIdOf(claimNumber);
  // A concurrent decision (or the deadline move) holds the lock briefly; the RPC fails at once, so retry.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await client.invokeRPC(flow.submitDecision, flowId, request);
    } catch (e) {
      if (e instanceof RpcLockConflictError) { await sleep(50 + attempt * 50); continue; }
      if (e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
        const state = await getClaim(claimNumber);
        return { accepted: false, reason: "decision not accepted: the claim is already closed", state };
      }
      throw e;
    }
  }
  throw new HttpError(503, "claim is busy, try again");
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  // POST /claims  — submit a claim
  if (req.method === "POST" && parts.length === 1 && parts[0] === "claims") {
    const claim = validateClaim(await readBody(req));
    try {
      await client.startFlow(flow, flowIdOf(claim.claimNumber), claim, {
        requestId: `submit-${claim.claimNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) throw new HttpError(409, "a claim with this number already exists");
      throw e;
    }
    return send(202, { claimNumber: claim.claimNumber, note: "accepted" });
  }
  // GET /claims/:n  — current state
  if (req.method === "GET" && parts.length === 2 && parts[0] === "claims") {
    return send(200, await getClaim(parts[1]!));
  }
  // POST /claims/:n/decisions  { role, decidedBy, approved, comment? }
  if (req.method === "POST" && parts.length === 3 && parts[0] === "claims" && parts[2] === "decisions") {
    const b = await readBody(req);
    if ((b.role !== "manager" && b.role !== "finance_director") || typeof b.approved !== "boolean" || typeof b.decidedBy !== "string" || !b.decidedBy) {
      throw new HttpError(400, "need role (manager|finance_director), decidedBy, approved (boolean), optional comment");
    }
    await getClaim(parts[1]!); // 404 when unknown
    const outcome = await submitDecision(parts[1]!, { role: b.role, decidedBy: b.decidedBy, approved: b.approved, comment: typeof b.comment === "string" ? b.comment : undefined });
    return send(outcome.accepted ? 200 : 409, outcome);
  }
  // POST /claims/:n/expire-manager-deadline — operator action: fire the 3-day timer now
  if (req.method === "POST" && parts.length === 3 && parts[2] === "expire-manager-deadline") {
    await client.skipTimer(flowIdOf(parts[1]!), StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId(MANAGER_TIMER_ID));
    return send(202, { ok: true });
  }
  throw new HttpError(404, "not found");
}

function validateClaim(b: any) {
  for (const k of ["claimNumber", "employee", "manager"]) {
    if (typeof b[k] !== "string" || !b[k].trim()) throw new HttpError(400, `${k} is required`);
  }
  if (typeof b.amountUsd !== "number" || !Number.isFinite(b.amountUsd) || b.amountUsd <= 0) throw new HttpError(400, "amountUsd must be a positive number");
  return { claimNumber: b.claimNumber, employee: b.employee, manager: b.manager, amountUsd: b.amountUsd, description: typeof b.description === "string" ? b.description : "" };
}

const server = createServer((req, res) => {
  route(req, res).catch((e: unknown) => {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
  });
});
server.listen(port, "127.0.0.1", () => console.log(`expense claims controller on http://127.0.0.1:${port}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  await rm(cacheDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
