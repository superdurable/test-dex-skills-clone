import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client, DexServiceError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { MeterController } from "./controller.js";
import { MeterReadingsFlow } from "./meter-flow.js";
import { InvalidReadingError, ReadingServices, meterId, parseReading } from "./readings.js";

function respond(response: ServerResponse, status: number, body: object): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 4_096) {
      request.resume();
      throw new InvalidReadingError("Reading exceeds 4096 bytes");
    }
    chunks.push(buffer);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidReadingError("Invalid JSON body");
  }
}

async function handle(
  controller: MeterController,
  stopping: AbortSignal,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && url.pathname === "/readings") {
      const reading = parseReading(await readJson(request));
      respond(response, 202, await controller.accept(reading));
      return;
    }
    if (request.method === "GET" && url.pathname === "/progress") {
      const id = meterId(url.searchParams.get("meter_id"));
      const snapshot = await controller.readProgress(id);
      if (snapshot) {
        respond(response, 200, { meter_id: id, ...snapshot });
      } else {
        respond(response, 404, { error: "No retained run for this meter" });
      }
      return;
    }
    respond(response, 404, { error: "Unknown route" });
  } catch (error) {
    if (error instanceof InvalidReadingError) {
      respond(response, 400, { error: error.message });
    } else {
      if (!stopping.aborted) console.error(error);
      const unavailable = stopping.aborted || error instanceof DexServiceError;
      respond(response, unavailable ? 503 : 500, {
        error: unavailable ? "Dex request unavailable" : "Controller request failed",
      });
    }
  }
}

async function main(): Promise<void> {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "8080");
  const host = process.env.HOST ?? "127.0.0.1";

  const flow = new MeterReadingsFlow(new ReadingServices(baseUrl));
  const registry = new Registry([flow]);
  const cacheRoot = resolve(".dex-local");
  mkdirSync(cacheRoot, { recursive: true });
  const cacheDir = mkdtempSync(join(cacheRoot, "blob-cache-"));
  const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, blobCache, {
    serverAddress,
    pull: { maxConcurrentTasks: 24, reservedRpcTasks: 4 },
  });
  const client = new Client(registry, blobCache, { serverAddress });
  const stopping = new AbortController();
  const controller = new MeterController(client, flow, stopping.signal);
  const server = createServer((request, response) => {
    void handle(controller, stopping.signal, request, response);
  });

  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    shutdown ??= (async () => {
      stopping.abort();
      await new Promise<void>((done) => server.close(() => done()));
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          blobCache.close();
          rmSync(cacheDir, { recursive: true, force: true });
        }
      }
    })();
    return shutdown;
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void stop().catch(reportFailure));
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    if (stopping.signal.aborted) return;
    await new Promise<void>((ready, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        ready();
      });
    });
    const address = server.address();
    if (address && typeof address === "object") {
      console.log(`Meter controller listening on ${address.address}:${address.port}`);
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

function reportFailure(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

void main().catch(reportFailure);
