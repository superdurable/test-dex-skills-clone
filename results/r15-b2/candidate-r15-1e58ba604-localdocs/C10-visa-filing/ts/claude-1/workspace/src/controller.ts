import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError, IdReusePolicy, InitialAttribute, type Client,
} from "@superdurable/dex";
import {
  FLOW_LIMIT_MS, applicationNumberAttr, applicationStatus, caseNumber, checkStatus, pickupSlot, travelerName,
  type ApplicationView, type VisaApplicationFlow,
} from "./visa-flow.js";

export const flowIdFor = (applicationNumber: string) => `visa-${applicationNumber}`;

/** Minimal controller: start, user actions, state reads. */
export class VisaController {
  public constructor(private readonly client: Client, private readonly flow: VisaApplicationFlow) {}

  /** Starts the process; a repeat for the same application number attaches to the existing run. */
  public async start(applicationNumber: string, traveler: string, documents: string[] = []): Promise<string> {
    return this.client.startFlow(this.flow, flowIdFor(applicationNumber), { applicationNumber, traveler, documents }, {
      requestId: `start-${applicationNumber}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [
        InitialAttribute.of(applicationNumberAttr, applicationNumber),
        InitialAttribute.of(travelerName, traveler),
        InitialAttribute.of(applicationStatus, "submitting"),
      ],
      timeoutMs: Number(process.env.VISA_FLOW_LIMIT_MS) || FLOW_LIMIT_MS, // 14-day legal limit; handleTimeout closes it as "expired"
    });
  }

  /** User action: traveler picks a pickup slot (only valid after approval). */
  public async selectPickupSlot(applicationNumber: string, slot: string): Promise<void> {
    await this.client.invokeRPC(this.flow.selectPickupSlot, flowIdFor(applicationNumber), slot);
  }

  /** Current state, readable while running and after closing. Undefined if unknown application. */
  public async getState(applicationNumber: string): Promise<ApplicationView | undefined> {
    const [status, check, kase, slot, traveler, num] = await this.client.getAttributes(
      flowIdFor(applicationNumber), applicationStatus, checkStatus, caseNumber, pickupSlot, travelerName, applicationNumberAttr);
    if (status === undefined && num === undefined) return undefined;
    return { applicationNumber: num, traveler, status, checkStatus: check, caseNumber: kase, pickupSlot: slot };
  }

  public listen(port: number): Server {
    const server = createServer((req, res) => {
      this.route(req, res).catch((e) => send(res, 500, { error: String(e?.message ?? e) }));
    });
    server.listen(port, "127.0.0.1");
    return server;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (req.method === "POST" && parts.length === 1 && parts[0] === "applications") {
      const b = await body(req);
      await this.start(String(b.applicationNumber), String(b.traveler), b.documents ?? []);
      return send(res, 202, { applicationNumber: b.applicationNumber });
    }
    if (parts[0] !== "applications" || parts.length < 2) return send(res, 404, { error: "not found" });
    const n = parts[1]!;
    if (req.method === "POST" && parts[2] === "pickup-slot") {
      try {
        await this.selectPickupSlot(n, String((await body(req)).slot));
      } catch (e) {
        return send(res, 409, { error: String((e as Error).message) });
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && parts.length === 2) {
      const s = await this.getState(n);
      return s ? send(res, 200, s) : send(res, 404, { error: "unknown application" });
    }
    if (req.method === "GET" && parts[2] === "events") return this.events(n, req, res);
    send(res, 404, { error: "not found" });
  }

  /** Server-sent events: current state first, then every change (fast intermediate statuses may be skipped). */
  private async events(n: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    let open = true;
    req.on("close", () => { open = false; });
    let last = "";
    while (open) {
      const s = await this.getState(n).catch(() => undefined);
      const j = JSON.stringify(s ?? null);
      if (j !== last) { res.write(`data: ${j}\n\n`); last = j; }
      await new Promise((r) => setTimeout(r, 1000));
    }
    res.end();
  }
}

function send(res: ServerResponse, code: number, obj: unknown): void {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
export { FlowAlreadyStartedError };
