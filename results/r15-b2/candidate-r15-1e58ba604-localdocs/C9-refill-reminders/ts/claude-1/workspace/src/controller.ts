import http from "node:http";
import {
  FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
  type Client,
} from "@superdurable/dex";
import {
  anchorMs, enteredTime, endState, lastMessageId, lastSentAt, nextReminderAt, sentCount, timeUnreadable,
  type PrescriptionReminderFlow, type PrescriptionInput,
} from "./flow.js";

/** Minimal controller: start, refill, STOP reply, read state. */
export class Controller {
  public constructor(private readonly client: Client, private readonly flow: PrescriptionReminderFlow) {}

  public async start(input: PrescriptionInput): Promise<{ runId: string | null }> {
    try {
      const runId = await this.client.startFlow(this.flow, input.prescriptionId, input, {
        requestId: `start-${input.prescriptionId}`, // a retried start attaches to the same run
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { runId };
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) return { runId: null };
      throw e;
    }
  }

  public refill(prescriptionId: string) { return this.end(prescriptionId, "refilled"); }
  public stopReply(prescriptionId: string) { return this.end(prescriptionId, "stop-reply"); }

  private async end(prescriptionId: string, kind: "refilled" | "stop-reply") {
    const rpc = kind === "refilled" ? this.flow.markRefilled : this.flow.recordStopReply;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.client.invokeRPC(rpc, prescriptionId);
        break;
      } catch (e) {
        // A closed flow already ended; the recorded state tells which event did.
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) break;
        // Lock conflict / unavailable: back off and retry (the RPC is idempotent).
        if (attempt >= 5) throw e;
        await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
      }
    }
    return this.state(prescriptionId);
  }

  public async state(prescriptionId: string) {
    let info;
    try {
      info = await this.client.describeFlow(prescriptionId);
    } catch (e) {
      if (e instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw e;
    }
    const [ended, sent, lastAt, msg, next, unreadable, entered, anchor] = await this.client.getAttributes(
      prescriptionId, endState, sentCount, lastSentAt, lastMessageId, nextReminderAt, timeUnreadable, enteredTime, anchorMs,
    );
    return {
      prescriptionId,
      flowStatus: info.status,
      remindersActive: ended === undefined && info.status === "running",
      endedBy: ended?.reason ?? null, // "refilled" | "stop-reply"
      endedAt: ended?.endedAt ?? null,
      remindersSent: sent ?? 0,
      lastSentAt: lastAt ?? null,
      lastMessageId: msg ?? null,
      nextReminderAt: ended ? null : next ?? null,
      chosenTimeText: entered ?? null,
      chosenTimeUnreadable: unreadable ?? false,
      firstReminderDueAt: anchor === undefined ? null : new Date(anchor).toISOString(),
    };
  }
}

export function serve(controller: Controller, port: number): http.Server {
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== "prescriptions") return send(404, { error: "not found" });
      if (req.method === "POST" && parts.length === 1) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const b = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        if (typeof b.prescriptionId !== "string" || typeof b.phoneNumber !== "string" || typeof b.firstReminderAt !== "string") {
          return send(400, { error: "prescriptionId, phoneNumber, firstReminderAt (strings) required" });
        }
        await controller.start({ prescriptionId: b.prescriptionId, phoneNumber: b.phoneNumber, firstReminderAt: b.firstReminderAt });
        return send(202, { accepted: true });
      }
      const id = parts[1];
      if (!id) return send(404, { error: "not found" });
      if (req.method === "POST" && parts[2] === "refill") return send(200, await controller.refill(id) ?? { error: "unknown prescription" });
      if (req.method === "POST" && parts[2] === "stop") return send(200, await controller.stopReply(id) ?? { error: "unknown prescription" });
      if (req.method === "GET" && parts.length === 2) {
        const s = await controller.state(id);
        return s ? send(200, s) : send(404, { error: "unknown prescription" });
      }
      send(404, { error: "not found" });
    } catch (e) {
      send(500, { error: String(e) });
    }
  });
  server.listen(port);
  return server;
}
