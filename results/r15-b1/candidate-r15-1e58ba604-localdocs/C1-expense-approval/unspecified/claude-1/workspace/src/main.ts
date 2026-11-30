import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError,
  RpcLockConflictError, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  ExpenseClaimFlow, HttpPayrollClient, deriveState, viewAttribute, paymentAttribute,
  type Claim, type DecisionRequest,
} from "./claimFlow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payrollUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);
const managerTimeoutMs = process.env.MANAGER_TIMEOUT_MS ? Number(process.env.MANAGER_TIMEOUT_MS) : undefined;

const flow = new ExpenseClaimFlow(new HttpPayrollClient(payrollUrl), managerTimeoutMs);
const registry = new Registry([flow]);
const cacheDir = await mkdtemp(join(tmpdir(), "claims-blob-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

class HttpError extends Error {
  public readonly status: number;
  public constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new HttpError(400, `${name} is required`);
  return value;
}

async function readState(claimNumber: string) {
  try {
    const [view, payment] = await client.getAttributes(claimNumber, viewAttribute, paymentAttribute);
    if (view === undefined) throw new HttpError(404, "claim not found"); // start not yet applied
    return deriveState(view, payment);
  } catch (error) {
    if (error instanceof FlowNotFoundError) throw new HttpError(404, "claim not found");
    throw error;
  }
}

/** Submit a claim. Flow ID is the claim number. */
async function submitClaim(body: any) {
  const amount = body?.amountUsd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
    throw new HttpError(400, "amountUsd must be a positive number");
  }
  const claim: Claim = {
    claimNumber: nonEmpty(body.claimNumber, "claimNumber"),
    employee: nonEmpty(body.employee, "employee"),
    manager: nonEmpty(body.manager, "manager"),
    amountUsd: amount,
    description: nonEmpty(body.description, "description"),
  };
  // Request ID derives from the whole claim: an identical resubmission attaches, a different claim with the same number conflicts.
  const requestId = createHash("sha256").update(JSON.stringify(claim)).digest("hex");
  try {
    await client.startFlow(flow, claim.claimNumber, claim, { requestId, ignoreAlreadyStarted: true });
  } catch (error) {
    if (error instanceof FlowAlreadyStartedError) throw new HttpError(409, "a claim with this number already exists");
    throw error;
  }
  // Wait until the Flow has recorded the claim so the response reflects real state.
  for (let i = 0; i < 100; i++) {
    try { return await readState(claim.claimNumber); } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 404) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return { claim, status: "awaiting_manager_approval" };
}

/** Manager or finance director decision. A decision that does not count gets 409. */
async function decide(claimNumber: string, body: any) {
  const by = body?.by;
  if (by !== "manager" && by !== "finance_director") throw new HttpError(400, "by must be manager or finance_director");
  const outcome = body?.decision;
  if (outcome !== "approve" && outcome !== "reject") throw new HttpError(400, "decision must be approve or reject");
  const request: DecisionRequest = {
    by, approve: outcome === "approve",
    ...(typeof body.comment === "string" && body.comment ? { comment: body.comment } : {}),
    ...(typeof body.user === "string" && body.user ? { user: body.user } : {}),
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const reply = await client.invokeRPC(flow.submitDecision, claimNumber, request);
      if (!reply.accepted) throw new HttpError(409, `decision not accepted: ${reply.reason}`);
      return { accepted: true, state: await readState(claimNumber) };
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        // Another decision is being recorded right now; retry and see its outcome.
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        try { await client.describeFlow(claimNumber); } catch (e) {
          if (e instanceof FlowNotFoundError) throw new HttpError(404, "claim not found");
          throw e;
        }
        throw new HttpError(409, "decision not accepted: claim is already closed");
      }
      throw error;
    }
  }
  throw new HttpError(409, "decision not accepted: claim is busy, try again");
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new HttpError(400, "invalid JSON"); }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    if (req.method === "POST" && parts.length === 1 && parts[0] === "claims") {
      return send(res, 201, await submitClaim(await readJson(req)));
    }
    if (req.method === "POST" && parts.length === 3 && parts[0] === "claims" && parts[2] === "decision") {
      return send(res, 200, await decide(parts[1], await readJson(req)));
    }
    if (req.method === "GET" && parts.length === 2 && parts[0] === "claims") {
      return send(res, 200, await readState(parts[1]));
    }
    send(res, 404, { error: "not found" });
  } catch (error) {
    if (error instanceof HttpError) return send(res, error.status, { error: error.message });
    console.error(error);
    send(res, 500, { error: "internal error" });
  }
});
server.listen(port, () => console.log(`claims controller listening on ${port}`));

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
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
