import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { DigitizationFlow, KINDS, MAX_BOXES, kindAttrs, totalBoxesAttr, type DigitizationInput } from "./flow.js";
import { BoxServices, type Kind } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const port = Number(process.env.PORT ?? 8080);

const flow = new DigitizationFlow(new BoxServices(servicesUrl));
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: process.env.BLOB_CACHE_DIR ?? (await mkdtemp(join(tmpdir(), "digitization-cache-"))), maxBytes: 256 << 20 });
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

const flowIdOf = (collectionId: string) => `digitization-${collectionId}`;

async function readState(collectionId: string) {
  const flowId = flowIdOf(collectionId);
  try {
    const reads = KINDS.flatMap((k) => [kindAttrs[k].done, kindAttrs[k].state, kindAttrs[k].note, kindAttrs[k].stop]);
    const values = (await client.getAttributes(flowId, totalBoxesAttr, ...(reads as [any, ...any[]]))) as unknown[];
    const total = values[0] as number | undefined;
    const kinds: Record<string, unknown> = {};
    KINDS.forEach((k, i) => {
      const [done, state, note, stop] = values.slice(1 + i * 4, 5 + i * 4) as [number?, string?, string?, boolean?];
      kinds[k] = { boxesDone: done ?? 0, totalBoxes: total, state: state ?? "running", stoppedEarly: state === "stopped", stopRequested: stop === true, note };
    });
    const info = await client.describeFlow(flowId);
    return { collectionId, status: info.status, kinds };
  } catch (e) {
    if (e instanceof FlowNotFoundError) return undefined;
    throw e;
  }
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}
async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const parts = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean);
    // POST /digitizations {collectionId, boxCount}
    if (req.method === "POST" && parts.length === 1 && parts[0] === "digitizations") {
      const body = await readJson(req);
      const input: DigitizationInput = { collectionId: String(body.collectionId ?? ""), boxCount: body.boxCount };
      if (!input.collectionId || !Number.isInteger(input.boxCount) || input.boxCount < 1 || input.boxCount > MAX_BOXES) {
        return send(res, 400, { error: `collectionId and boxCount (1..${MAX_BOXES}) are required` });
      }
      try {
        await client.startFlow(flow, flowIdOf(input.collectionId), input, {
          requestId: `start-${input.collectionId}-${input.boxCount}`,
          ignoreAlreadyStarted: true, // a repeated identical start attaches to the existing run
        });
      } catch (e) {
        if (e instanceof FlowAlreadyStartedError) return send(res, 409, { error: "collection already digitized or in progress" });
        throw e;
      }
      return send(res, 202, { collectionId: input.collectionId });
    }
    // POST /digitizations/:id/stop {kinds?: ["ocr"|"color-correction"]}
    if (req.method === "POST" && parts.length === 3 && parts[0] === "digitizations" && parts[2] === "stop") {
      const body = await readJson(req);
      const kinds = body.kinds as Kind[] | undefined;
      if (kinds && !kinds.every((k) => KINDS.includes(k))) return send(res, 400, { error: "unknown kind" });
      try {
        await client.invokeRPC(flow.stopDigitization, flowIdOf(parts[1]), { kinds });
      } catch (e) {
        if (e instanceof FlowNotActiveOrNotFoundError) {
          return send(res, 409, { error: "digitization is not running", state: await readState(parts[1]) ?? null });
        }
        throw e;
      }
      return send(res, 200, { stopRequested: true });
    }
    // GET /digitizations/:id
    if (req.method === "GET" && parts.length === 2 && parts[0] === "digitizations") {
      const state = await readState(parts[1]);
      return state ? send(res, 200, state) : send(res, 404, { error: "not found" });
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e instanceof Error ? e.message : "internal error" });
  }
});
server.listen(port, () => console.log(`controller listening on ${port}`));

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
