import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir } from "node:fs/promises";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { MeterController } from "./controller.js";
import { MeterReadingsFlow } from "./meter-flow.js";
import { parseReading } from "./reading.js";
import { WaterServices } from "./services.js";

const address = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";
const port = Number(process.env.PORT ?? "8080");
if (!Number.isInteger(port) || port < 0 || port > 65_535) {
  throw new Error("PORT must be an integer between 0 and 65535");
}

const servicesUrl = new URL(process.env.DEX_TEST_SERVICES_URL ?? "");
if (!["http:", "https:"].includes(servicesUrl.protocol)) {
  throw new Error("DEX_TEST_SERVICES_URL must be an HTTP(S) URL");
}
if (!servicesUrl.pathname.endsWith("/")) {
  servicesUrl.pathname += "/";
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) {
      throw new RangeError("Reading body exceeds 16 KiB");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const flow = new MeterReadingsFlow(new WaterServices(servicesUrl));
const registry = new Registry([flow]);
await mkdir(cacheDirectory, { recursive: true });
const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
const worker = new Worker(registry, cache, {
  serverAddress: address,
  pull: { maxConcurrentTasks: 24, reservedRpcTasks: 4 },
});
const client = new Client(registry, cache, { serverAddress: address });
const stopping = new AbortController();
const controller = new MeterController(client, flow, stopping.signal);

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "POST" && path === "/readings") {
      let reading;
      try {
        reading = parseReading(await readBody(req));
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : "Invalid reading" });
        return;
      }
      json(res, 202, await controller.submitReading(reading));
      return;
    }
    const meter = /^\/meters\/([^/]+)$/.exec(path);
    if (req.method === "GET" && meter?.[1]) {
      let meterId;
      try {
        meterId = decodeURIComponent(meter[1]);
      } catch {
        json(res, 400, { error: "Invalid meter ID encoding" });
        return;
      }
      json(res, 200, await controller.getMeterState(meterId));
      return;
    }
    json(res, 404, { error: "Unknown route" });
  } catch (error) {
    if (!stopping.signal.aborted) {
      console.error("Controller request failed", error);
    }
    json(res, 503, { error: "Request could not be confirmed" });
  }
});

async function stop(): Promise<void> {
  stopping.abort();
  try {
    await worker.close();
  } finally {
    try {
      await client.close();
    } finally {
      cache.close();
    }
  }
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
} catch (error) {
  await stop();
  throw error;
}

const bound = server.address();
if (bound && typeof bound !== "string") {
  console.log(`Meter controller listening on http://127.0.0.1:${bound.port}`);
}

function shutdown(): void {
  if (stopping.signal.aborted) {
    return;
  }
  server.close();
  stop().catch((error: unknown) => {
    console.error("Shutdown failed", error);
    process.exitCode = 1;
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
