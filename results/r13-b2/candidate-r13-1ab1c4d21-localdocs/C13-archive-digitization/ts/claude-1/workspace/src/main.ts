import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, InitialAttribute,
  RpcLockConflictError, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { mkdirSync } from "node:fs";
import {
  DigitizationFlow, KINDS, colorState, initialState, ocrState, type KindState,
} from "./digitization-flow.js";
import type { Kind } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 3000);
const cacheDir = process.env.BLOB_CACHE_DIR ?? "./.blob-cache";
mkdirSync(cacheDir, { recursive: true });

const flow = new DigitizationFlow(servicesUrl);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowIdOf = (collectionId: string) => `digitization-${collectionId}`;

async function readStatus(collectionId: string) {
  const flowId = flowIdOf(collectionId);
  const info = await client.describeFlow(flowId);
  const [ocr, color] = await client.getAttributes(flowId, ocrState, colorState);
  const kinds: Record<Kind, KindState | undefined> = { ocr, color };
  return { collectionId, flowStatus: info.status, ocr: kinds.ocr, color: kinds.color };
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return text ? JSON.parse(text) : {};
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    const parts = url.pathname.split("/").filter(Boolean); // digitizations/:id[/stop]
    if (parts[0] !== "digitizations") return send(res, 404, { error: "not found" });

    if (req.method === "POST" && parts.length === 1) {
      const body = await readBody(req);
      const collectionId = body.collectionId;
      const boxCount = body.boxCount;
      if (typeof collectionId !== "string" || !collectionId || !Number.isInteger(boxCount) || boxCount < 0 || boxCount > 2000) {
        return send(res, 400, { error: "collectionId (string) and boxCount (integer 0..2000) are required" });
      }
      // One digitization per collection; a repeated start attaches to the existing run.
      await client.startFlow(flow, flowIdOf(collectionId), { collectionId, boxCount }, {
        requestId: `start-${collectionId}`,
        ignoreAlreadyStarted: true,
        attributes: [
          InitialAttribute.of(ocrState, initialState(boxCount)),
          InitialAttribute.of(colorState, initialState(boxCount)),
        ],
      }).catch((e: unknown) => {
        if (e instanceof FlowAlreadyStartedError) return;
        throw e;
      });
      return send(res, 202, await readStatus(collectionId));
    }
    if (parts.length >= 2) {
      const collectionId = decodeURIComponent(parts[1]);
      if (req.method === "GET" && parts.length === 2) {
        return send(res, 200, await readStatus(collectionId));
      }
      if (req.method === "POST" && parts[2] === "stop") {
        const body = await readBody(req);
        const kinds: Kind[] | undefined = body.kinds;
        if (kinds !== undefined && (!Array.isArray(kinds) || kinds.some((k) => !KINDS.includes(k)))) {
          return send(res, 400, { error: `kinds must be a subset of ${KINDS.join(", ")}` });
        }
        for (let attempt = 0; ; attempt++) {
          try {
            await client.invokeRPC(flow.stopDigitization, flowIdOf(collectionId), { kinds });
            break;
          } catch (e) {
            if (e instanceof RpcLockConflictError && attempt < 5) continue;
            throw e;
          }
        }
        return send(res, 200, await readStatus(collectionId));
      }
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) {
      return send(res, 409, { error: "digitization has ended or does not exist" });
    }
    send(res, 500, { error: String(e) });
  }
});
server.listen(port, () => console.log(`controller on :${port}`));

let stopping = false;
async function shutdown(): Promise<void> {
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
