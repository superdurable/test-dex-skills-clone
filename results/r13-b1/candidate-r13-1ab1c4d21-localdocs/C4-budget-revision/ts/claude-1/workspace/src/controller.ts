import { createServer, type IncomingMessage, type Server } from "node:http";
import { createHash } from "node:crypto";
import {
  FlowAlreadyStartedError,
  LongPollTimeoutError,
  type Client,
} from "@superdurable/dex";
import { BudgetRevisionRoundFlow, reportData, reportText, roundAdjustments, roundFinished, type Adjustment } from "./flow.js";

/**
 * Minimal controller (no UI).
 *   POST /rounds                 {"roundId":"2026-Q4","adjustments":[{"department":"Marketing","amountUsd":1200}]}
 *   GET  /rounds/:id             per-department stage/outcome, finished flag
 *   GET  /rounds/:id/report      the finance report (text/plain; add ?format=json for rows); 404 until finished
 *   GET  /rounds/:id/wait?ms=N   long-poll until the round ends (default 30s)
 * The only user action is starting a round: approvals are made by the approval service.
 */
export function startController(client: Client, flow: BudgetRevisionRoundFlow, port: number): Promise<Server> {
  const send = (res: import("node:http").ServerResponse, status: number, body: unknown, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body, null, 2));
  };
  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);
      if (req.method === "POST" && parts.length === 1 && parts[0] === "rounds") {
        const body = (await readBody(req)) as { roundId?: unknown; adjustments?: unknown };
        if (typeof body.roundId !== "string" || body.roundId === "" || !Array.isArray(body.adjustments)) {
          return send(res, 400, { error: "roundId (string) and adjustments (list) are required" });
        }
        const adjustments: Adjustment[] = [];
        for (const a of body.adjustments as Partial<Adjustment>[]) {
          if (typeof a?.department !== "string" || a.department === "" || typeof a.amountUsd !== "number" || !Number.isFinite(a.amountUsd)) {
            return send(res, 400, { error: "each adjustment needs department (string) and amountUsd (number)" });
          }
          adjustments.push({ department: a.department, amountUsd: a.amountUsd });
        }
        if (new Set(adjustments.map((a) => a.department)).size !== adjustments.length) {
          return send(res, 400, { error: "one adjustment per department" });
        }
        // The same round id with the same list is a retry of one start; a different list is a conflict.
        const requestId = `start-${body.roundId}-${createHash("sha256").update(JSON.stringify(adjustments)).digest("hex").slice(0, 16)}`;
        try {
          await client.startFlow(flow, body.roundId, { adjustments }, {
            requestId,
            ignoreAlreadyStarted: true,
            attributes: [InitialAdjustments(adjustments)],
          });
        } catch (error) {
          if (error instanceof FlowAlreadyStartedError) {
            return send(res, 409, { error: `round ${body.roundId} already exists with different adjustments` });
          }
          throw error;
        }
        return send(res, 202, { roundId: body.roundId, started: true });
      }
      if (req.method === "GET" && parts[0] === "rounds" && parts.length >= 2) {
        const roundId = decodeURIComponent(parts[1]!);
        const sub = parts[2];
        if (sub === undefined) {
          const status = await client.invokeRPC(flow.getRoundStatus, roundId);
          return send(res, 200, status);
        }
        if (sub === "wait") {
          const ms = Math.min(Number(url.searchParams.get("ms") ?? 30_000) || 30_000, 120_000);
          try {
            await client.waitForFlow(roundId, ms);
          } catch (error) {
            if (!(error instanceof LongPollTimeoutError)) throw error;
          }
          return send(res, 200, await client.invokeRPC(flow.getRoundStatus, roundId));
        }
        if (sub === "report") {
          const [finished, text, data] = await client.getAttributes(roundId, roundFinished, reportText, reportData);
          if (finished !== true) return send(res, 404, { error: "round not finished yet" });
          return url.searchParams.get("format") === "json" ? send(res, 200, data) : send(res, 200, text ?? "", "text/plain; charset=utf-8");
        }
      }
      send(res, 404, { error: "not found" });
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

import { InitialAttribute } from "@superdurable/dex";
function InitialAdjustments(adjustments: Adjustment[]) {
  return InitialAttribute.of(roundAdjustments, adjustments);
}
