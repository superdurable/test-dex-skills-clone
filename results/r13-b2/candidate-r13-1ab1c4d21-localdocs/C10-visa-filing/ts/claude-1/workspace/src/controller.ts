// Minimal controller: starts the process, triggers every user action, reads state.
// Worker + Client + a small HTTP API (no UI).
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Attribute, AttributeMatch, Client, FlowAlreadyStartedError, IdReusePolicy, InitialAttribute,
  FlowTimeoutPolicy, Registry, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import { Services } from "./services.js";
import {
  APPLICATION_DEADLINE_MS, VisaApplicationFlow, applicant, caseNumber, checkStatus, pickupSlot,
  revision, status, type ApplicationView, type PickupResult, type VisaApplicationInput,
} from "./visa-application-flow.js";

export class VisaController {
  private constructor(
    readonly flow: VisaApplicationFlow, readonly client: Client, private readonly worker: Worker,
    private readonly closeCache: () => void,
  ) {}

  static async create(serverAddress: string, services = Services.fromEnvironment()): Promise<VisaController> {
    const flow = new VisaApplicationFlow(services);
    const registry = new Registry([flow]);
    const dir = await mkdtemp(join(tmpdir(), "visa-blob-"));
    const cache = openBlobCache({ directory: dir, maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (e) { await worker.close(); cache.close(); throw e; }
    const client = new Client(registry, cache, { serverAddress });
    return new VisaController(flow, client, worker, () => cache.close());
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.closeCache();
  }

  /** Action: start the process. Flow ID = application number. Safe to repeat. */
  async startApplication(input: VisaApplicationInput): Promise<void> {
    try {
      await this.client.startFlow(this.flow, input.applicationNumber, input, {
        requestId: `start-${input.applicationNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        timeoutMs: APPLICATION_DEADLINE_MS,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        timeoutHandlerOptions: { methodTimeoutMs: 60_000, lockAttributes: [status.lock()] },
        attributes: [
          InitialAttribute.of(applicant, { applicationNumber: input.applicationNumber, traveler: input.traveler }),
          InitialAttribute.of(status, "submitting"),
          InitialAttribute.of(revision, 1),
        ],
      });
    } catch (e) {
      if (!(e instanceof FlowAlreadyStartedError)) throw e;
    }
  }

  /** Action: the traveler picks a passport pickup slot (only after approval). */
  async choosePickupSlot(applicationNumber: string, slot: string): Promise<PickupResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPC(this.flow.choosePickupSlot, applicationNumber, slot);
      } catch (e) {
        if (e instanceof RpcLockConflictError && attempt < 10) {
          await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
          continue;
        }
        throw e;
      }
    }
  }

  /** Read state (works for open and closed applications). */
  async getState(applicationNumber: string) {
    const [s, c, n, p, r] = await this.client.getAttributes(
      applicationNumber, status, checkStatus, caseNumber, pickupSlot, revision);
    const info = await this.client.describeFlow(applicationNumber);
    return {
      applicationNumber, status: s, checkStatus: c, caseNumber: n, pickupSlot: p,
      revision: r ?? 0, flowStatus: info.status,
    };
  }

  /** Long-poll: resolves with the state once revision differs from `after`, or on timeout. */
  async watch(applicationNumber: string, after: number, timeoutMs: number) {
    try {
      await this.client.waitForAttributeMatch(applicationNumber, revision,
        AttributeMatch.greaterThan(after), { requestTimeoutMs: timeoutMs });
    } catch {
      // timeout, or the Flow closed: fall through and read the committed state.
    }
    return this.getState(applicationNumber);
  }
}

function send(res: http.ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

export function createServer(controller: VisaController): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (req.method === "POST" && parts.length === 1 && parts[0] === "applications") {
        const b = await readJson(req);
        if (!b.applicationNumber || !b.traveler) return send(res, 400, { error: "applicationNumber and traveler required" });
        await controller.startApplication({ applicationNumber: b.applicationNumber, traveler: b.traveler, documents: b.documents ?? [] });
        return send(res, 202, { applicationNumber: b.applicationNumber });
      }
      if (parts[0] === "applications" && parts.length >= 2) {
        const id = parts[1];
        if (req.method === "GET" && parts.length === 2) return send(res, 200, await controller.getState(id));
        if (req.method === "GET" && parts[2] === "watch") {
          return send(res, 200, await controller.watch(id, Number(url.searchParams.get("after") ?? 0),
            Number(url.searchParams.get("timeoutMs") ?? 25_000)));
        }
        if (req.method === "GET" && parts[2] === "events") { // server-sent events: live updates without reload
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
          let last = -1, open = true;
          req.on("close", () => { open = false; });
          while (open) {
            const s = await controller.watch(id, last, 25_000);
            if (s.revision !== last) { last = s.revision; res.write(`data: ${JSON.stringify(s)}\n\n`); }
            if (s.flowStatus !== "running") { res.end(); break; }
          }
          return;
        }
        if (req.method === "POST" && parts[2] === "pickup") {
          const b = await readJson(req);
          if (!b.slot) return send(res, 400, { error: "slot required" });
          const r = await controller.choosePickupSlot(id, b.slot);
          return send(res, r.accepted ? 200 : 409, r);
        }
      }
      send(res, 404, { error: "not found" });
    } catch (e: any) {
      send(res, 500, { error: String(e?.message ?? e) });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 8080);
  const controller = await VisaController.create(address);
  const server = createServer(controller).listen(port, () => console.log(`visa controller on :${port}`));
  const shutdown = async () => { server.close(); await controller.stop(); process.exit(0); };
  process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
}
