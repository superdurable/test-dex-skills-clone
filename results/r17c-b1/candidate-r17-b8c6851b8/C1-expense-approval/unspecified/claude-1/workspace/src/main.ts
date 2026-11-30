import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import {
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, IdReusePolicy,
  RpcLockConflictError,
} from "@superdurable/dex";
import { startDexApplication } from "./app.js";
import { claimState } from "./flow.js";
import type { Claim, DecisionInput } from "./claim.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payrollBaseUrl = process.env.DEX_TEST_SERVICES_URL;
if (!payrollBaseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 3000);
const managerDeadlineMs = Number(process.env.MANAGER_DEADLINE_MS ?? 3 * 24 * 3600_000);

const app = await startDexApplication({ serverAddress, payrollBaseUrl, managerDeadlineMs });

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}
const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "claims") return send(res, 404, { error: "not found" });

    // POST /claims : submit
    if (req.method === "POST" && parts.length === 1) {
      const b = await readJson(req);
      if (!str(b.claimNumber) || !str(b.employee) || !str(b.manager) || !str(b.description) ||
          typeof b.amountUsd !== "number" || !Number.isFinite(b.amountUsd) || b.amountUsd <= 0) {
        return send(res, 400, { error: "claimNumber, employee, manager, description (strings) and positive amountUsd are required" });
      }
      const claim: Claim = { claimNumber: b.claimNumber, employee: b.employee, manager: b.manager, amountUsd: b.amountUsd, description: b.description };
      // Same payload retried => same request ID => attaches; a different claim reusing the number => 409.
      const requestId = "submit-" + createHash("sha256").update(JSON.stringify(claim)).digest("hex");
      try {
        await app.client.startFlow(app.flow, claim.claimNumber, claim, {
          requestId, ignoreAlreadyStarted: true, idReusePolicy: IdReusePolicy.DISALLOW,
        });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(res, 409, { error: "claim number already exists" });
        throw e;
      }
      return send(res, 202, { claimNumber: claim.claimNumber });
    }

    // GET /claims/:n : state
    if (req.method === "GET" && parts.length === 2) {
      try {
        const [state] = await app.client.getAttributes(parts[1], claimState);
        if (!state) return send(res, 202, { claimNumber: parts[1], status: "submitted" });
        return send(res, 200, {
          claimNumber: state.claim.claimNumber, status: state.status,
          awaitingDecisionFrom: state.awaitingDecisionFrom ?? null,
          escalatedToFinanceDirector: state.escalated,
          decision: state.decision ?? null,
          paymentNumber: state.paymentNumber ?? null,
          claim: state.claim,
        });
      } catch (e) {
        if (e instanceof FlowNotFoundError) return send(res, 404, { error: "claim not found" });
        throw e;
      }
    }

    // POST /claims/:n/decision : manager or finance director approves/rejects
    if (req.method === "POST" && parts.length === 3 && parts[2] === "decision") {
      const b = await readJson(req);
      if ((b.role !== "manager" && b.role !== "finance_director") || !str(b.decidedBy) || typeof b.approve !== "boolean") {
        return send(res, 400, { error: "role (manager|finance_director), decidedBy and boolean approve are required" });
      }
      const input: DecisionInput = { role: b.role, decidedBy: b.decidedBy, approve: b.approve, comment: typeof b.comment === "string" ? b.comment : undefined };
      try {
        // A lock conflict means the handler did not run; retry so a losing decider gets a definite answer.
        for (let attempt = 0; ; attempt++) {
          try {
            const result = await app.client.invokeRPC(app.flow.decideClaim, parts[1], input);
            return send(res, result.accepted ? 200 : 409, result);
          } catch (e) {
            if (!(e instanceof RpcLockConflictError) || attempt >= 5) throw e;
            await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
          }
        }
      } catch (e) {
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
          // Closed claim: rejected, paid, or already completed. Not found vs decided is told by state.
          try {
            const [state] = await app.client.getAttributes(parts[1], claimState);
            if (state) return send(res, 409, { accepted: false, reason: `claim already ${state.status}` });
          } catch (inner) { if (!(inner instanceof FlowNotFoundError)) throw inner; }
          return send(res, 404, { error: "claim not found" });
        }
        if (e instanceof RpcLockConflictError) return send(res, 503, { error: "busy, try again" });
        throw e;
      }
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "internal error" });
  }
});
server.listen(port, () => console.log(`expense-claims controller listening on ${port}`));

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    await app.stop();
    process.exit(0);
  });
}
