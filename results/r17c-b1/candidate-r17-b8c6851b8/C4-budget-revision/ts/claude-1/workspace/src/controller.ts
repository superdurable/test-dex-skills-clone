import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  Client,
  FlowAlreadyStartedError,
  IdReusePolicy,
  LongPollTimeoutError,
  Registry,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RevisionRoundFlow, type Adjustment, type RoundReport, type RoundState } from "./revision-round-flow.js";

/**
 * Minimal controller (no UI). It runs the Dex Worker and Client in one process and exposes:
 *   POST /rounds            {"roundId"?: string, "adjustments":[{"department","amountUsd"}]}  -> starts a round
 *   GET  /rounds/:id        current state of every department (+ report when finished)
 *   GET  /rounds/:id/report ?waitMs=N  waits (bounded) for the round to end, returns the report (JSON; ?format=text for text)
 * A round has no mid-flight user actions: starting it is the only user action.
 */
const serverAddress = process.env.DEX_ADDRESS ?? process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.CONTROLLER_PORT ?? 8080);
const flowIdOf = (roundId: string) => `budget-round-${roundId}`;

const flow = new RevisionRoundFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "revision-round-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

function send(res: http.ServerResponse, status: number, body: unknown, text = false): void {
  res.writeHead(status, { "Content-Type": text ? "text/plain; charset=utf-8" : "application/json" });
  res.end(text ? String(body) : JSON.stringify(body, null, 2));
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function parseAdjustments(raw: unknown): Adjustment[] {
  if (!Array.isArray(raw)) throw new TypeError("adjustments must be an array");
  const seen = new Set<string>();
  return raw.map((item) => {
    const a = item as Partial<Adjustment>;
    if (typeof a.department !== "string" || a.department.trim() === "") throw new TypeError("department required");
    if (typeof a.amountUsd !== "number" || !Number.isFinite(a.amountUsd)) throw new TypeError("amountUsd must be a number");
    if (seen.has(a.department)) throw new TypeError(`duplicate department ${a.department}`);
    seen.add(a.department);
    return { department: a.department, amountUsd: a.amountUsd };
  });
}

async function state(roundId: string): Promise<RoundState | undefined> {
  try {
    return await client.invokeRPC(flow.getRoundState, flowIdOf(roundId));
  } catch (error) {
    if ((error as Error).constructor.name.includes("NotFound")) return undefined;
    throw error;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    if (req.method === "POST" && url.pathname === "/rounds") {
      const body = (await readBody(req)) as { roundId?: string; adjustments?: unknown };
      const roundId = body.roundId ?? randomUUID();
      const adjustments = parseAdjustments(body.adjustments);
      try {
        await client.startFlow(flow, flowIdOf(roundId), { roundId, adjustments }, {
          requestId: `start-${roundId}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
        });
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) return send(res, 409, { error: "round already exists" });
        throw error;
      }
      return send(res, 202, { roundId, flowId: flowIdOf(roundId) });
    }
    if (req.method === "GET" && parts[0] === "rounds" && parts.length === 2) {
      const s = await state(parts[1]!);
      return s ? send(res, 200, s) : send(res, 404, { error: "unknown round" });
    }
    if (req.method === "GET" && parts[0] === "rounds" && parts[2] === "report") {
      const waitMs = Math.min(Number(url.searchParams.get("waitMs") ?? 0), 120_000);
      try {
        if (waitMs > 0) await client.waitForFlow(flowIdOf(parts[1]!), waitMs);
      } catch (error) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
      }
      const s = await state(parts[1]!);
      if (!s) return send(res, 404, { error: "unknown round" });
      const report: RoundReport | undefined = s.report;
      if (!report) return send(res, 202, { phase: "running", departments: s.departments });
      return url.searchParams.get("format") === "text" ? send(res, 200, report.text, true) : send(res, 200, report);
    }
    send(res, 404, { error: "not found" });
  } catch (error) {
    send(res, error instanceof TypeError ? 400 : 500, { error: (error as Error).message });
  }
});
server.listen(port, () => console.log(`controller listening on :${port}, dex ${serverAddress}`));

async function stop(): Promise<void> {
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
