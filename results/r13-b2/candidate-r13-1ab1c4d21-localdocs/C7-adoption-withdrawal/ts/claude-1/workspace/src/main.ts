import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, FlowTimeoutPolicy, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  AdoptionApplicationFlow, animalAttr, applicantAttr, applicationNumberAttr, decisionRequested, initialApplicationAttributes,
  phase, reasonAttr, stoppedVisitNumberAttr, visitNumberAttr, visitOutcomeAttr, type ApplicationInput,
} from "./applicationFlow.js";
import {
  HomeVisitFlow, VISIT_TIMEOUT_MS, visitApplication, visitStatus, visitStopReason, type VisitInput,
} from "./homeVisitFlow.js";
import { VisitService } from "./visitService.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

let client!: Client;
const visitFlow = new HomeVisitFlow(new VisitService(servicesUrl));
const applicationFlow = new AdoptionApplicationFlow(() => client, visitFlow);
const registry = new Registry([visitFlow, applicationFlow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "adoption-cache-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
client = new Client(registry, blobCache, { serverAddress });

// ---- controller operations ----

const isGone = (e: unknown) => e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError || e instanceof FlowClosingError;

async function withLockRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await call(); } catch (e) {
      if (!(e instanceof RpcLockConflictError) || attempt >= 15) throw e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function applicationState(applicationNumber: string) {
  const [ph, num, applicant, animal, visitNumber, outcome, reason, stopped] = await client.getAttributes(
    applicationNumber, phase, applicationNumberAttr, applicantAttr, animalAttr, visitNumberAttr, visitOutcomeAttr, reasonAttr,
    stoppedVisitNumberAttr);
  const info = await client.describeFlow(applicationNumber);
  return {
    applicationNumber: num ?? applicationNumber, applicant, animal, state: ph, reason, visitNumber, visitResult: outcome,
    stoppedVisitNumber: stopped, flowStatus: info.status,
  };
}

async function visitState(visitNumber: string) {
  const [status, application, stopReason] = await client.getAttributes(visitNumber, visitStatus, visitApplication, visitStopReason);
  const info = await client.describeFlow(visitNumber);
  return { visitNumber, status, applicationNumber: application, stopReason, flowStatus: info.status };
}

async function startApplication(input: ApplicationInput) {
  try {
    await client.startFlow(applicationFlow, input.applicationNumber, input, {
      requestId: `application:${input.applicationNumber}`, // a resend of the same submission is a no-op
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: initialApplicationAttributes(input),
    });
  } catch (e) {
    if (e instanceof FlowAlreadyStartedError) return { status: 409, body: { error: "application number already used" } };
    throw e;
  }
  return { status: 202, body: await applicationState(input.applicationNumber) };
}

async function withdraw(applicationNumber: string) {
  try {
    const out = await withLockRetry(() => client.invokeRPC(applicationFlow.withdrawApplication, applicationNumber, {}));
    return { status: 200, body: out };
  } catch (e) {
    if (!isGone(e)) throw e;
    const s = await applicationState(applicationNumber); // closed: decided or already withdrawn
    return { status: 200, body: { outcome: s.state === "withdrawn" ? "already-withdrawn" : "ignored-already-decided", phase: s.state } };
  }
}

async function decide(applicationNumber: string, decision: "approve" | "decline") {
  try {
    const out = await withLockRetry(() => client.invokeRPC(applicationFlow.recordDecision, applicationNumber, { decision }));
    return { status: out.accepted ? 200 : 409, body: out };
  } catch (e) {
    if (!isGone(e)) throw e;
    const s = await applicationState(applicationNumber);
    return { status: 409, body: { accepted: false, phase: s.state, reason: "application is already closed" } };
  }
}

async function startVisit(input: VisitInput, requestId: string, reuse: IdReusePolicy) {
  try {
    await client.startFlow(visitFlow, input.visitNumber, input, {
      requestId, ignoreAlreadyStarted: true, idReusePolicy: reuse,
      timeoutMs: VISIT_TIMEOUT_MS, timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      attributes: [
        InitialAttribute.of(visitStatus, "booking"),
        ...(input.applicationNumber ? [InitialAttribute.of(visitApplication, input.applicationNumber)] : []),
      ],
    });
  } catch (e) {
    if (e instanceof FlowAlreadyStartedError) return { status: 409, body: { error: "visit number already used or running" } };
    throw e;
  }
  return { status: 202, body: await visitState(input.visitNumber) };
}

// ---- tiny HTTP layer ----

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}

async function route(req: IncomingMessage): Promise<{ status: number; body: unknown }> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [kind, id, action] = parts;
  const m = req.method;
  if (kind === "applications") {
    if (m === "POST" && !id) {
      const b = await readJson(req);
      if (!b.applicationNumber || !b.applicant || !b.animal) return { status: 400, body: { error: "applicationNumber, applicant, animal required" } };
      return startApplication({ applicationNumber: String(b.applicationNumber), applicant: String(b.applicant), animal: String(b.animal) });
    }
    if (m === "GET" && id && !action) return { status: 200, body: await applicationState(id) };
    if (m === "POST" && id && action === "withdraw") return withdraw(id);
    if (m === "POST" && id && action === "decision") {
      const b = await readJson(req);
      return decide(id, b.decision);
    }
  }
  if (kind === "visits") {
    if (m === "POST" && !id) {
      const b = await readJson(req);
      if (!b.visitNumber) return { status: 400, body: { error: "visitNumber required" } };
      return startVisit({ visitNumber: String(b.visitNumber), applicationNumber: b.applicationNumber, applicant: b.applicant, animal: b.animal },
        b.requestId ?? randomUUID(), IdReusePolicy.DISALLOW);
    }
    if (m === "GET" && id) return { status: 200, body: await visitState(id) };
    if (m === "POST" && id && action === "stop") {
      try {
        return { status: 200, body: await client.invokeRPC(visitFlow.stopVisit, id, { reason: "stopped by visit team" }) };
      } catch (e) {
        if (!isGone(e)) throw e;
        return { status: 200, body: { accepted: false, status: (await visitState(id)).status } };
      }
    }
    if (m === "POST" && id && action === "retry") { // a new run for a closed visit; a repeat of one retry request keeps its requestId
      const b = await readJson(req);
      const prior = await visitState(id);
      return startVisit({ visitNumber: id, applicationNumber: prior.applicationNumber }, b.requestId ?? randomUUID(), IdReusePolicy.ALLOW_IF_NOT_RUNNING);
    }
  }
  return { status: 404, body: { error: "not found" } };
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  let out: { status: number; body: unknown };
  try { out = await route(req); } catch (e) {
    out = e instanceof FlowNotFoundError || e instanceof FlowNotActiveOrNotFoundError
      ? { status: 404, body: { error: "not found" } }
      : { status: e instanceof DexServiceError ? 502 : 500, body: { error: String((e as Error).message ?? e) } };
  }
  res.writeHead(out.status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(out.body, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));
});
server.listen(port, () => console.log(`controller listening on :${port}`));

async function shutdown() {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
void decisionRequested;
