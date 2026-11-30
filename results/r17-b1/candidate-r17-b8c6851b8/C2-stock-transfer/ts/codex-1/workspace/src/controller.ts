import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import {
  Client,
  DexServiceError,
  FlowAlreadyStartedError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  Registry,
  Worker,
  openBlobCache,
} from "@superdurable/dex";
import {
  WarehouseTransferFlow,
  operationDeadline,
  stageBudgetMs,
  transferProgress,
  transferRequest,
} from "./transfer-flow.js";
import { parseTransfer } from "./transfer.js";
import { Warehouse } from "./warehouse.js";

const transferIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readStartRequest(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) {
      request.resume();
      throw new RequestError(413, "Transfer request exceeds 64 KiB");
    }
    chunks.push(chunk);
  }

  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const transfer = parseTransfer(body);
    const { transferId } = body as { transferId?: unknown };
    if (typeof transferId !== "string" || !transferIdPattern.test(transferId)) {
      throw new TypeError("Provide a transferId of 1 to 128 letters, digits, dots, underscores, or hyphens, starting with a letter or digit");
    }
    return { transferId, transfer };
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestError(400, "Expected a JSON request body");
    if (error instanceof TypeError) throw new RequestError(400, error.message);
    throw error;
  }
}

async function handle(request: IncomingMessage, response: ServerResponse, client: Client, flow: WarehouseTransferFlow) {
  const path = request.url?.split("?", 1)[0];
  if (request.method === "POST" && path === "/transfers") {
    const { transferId, transfer } = await readStartRequest(request);
    const requestId = createHash("sha256").update(JSON.stringify(transfer)).digest("hex");
    const runId = await client.startFlow(flow, transferId, transfer, {
      requestId,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [
        InitialAttribute.of(transferRequest, transfer),
        InitialAttribute.of(transferProgress, { status: "in_progress", stage: "check_stock" }),
        InitialAttribute.of(operationDeadline, BigInt(Date.now() + stageBudgetMs)),
      ],
    });
    response.setHeader("location", `/transfers/${transferId}`);
    send(response, 202, { transferId, runId });
    return;
  }

  const transferId = path?.match(/^\/transfers\/([^/]+)$/)?.[1];
  if (request.method === "GET" && transferId && transferIdPattern.test(transferId)) {
    const [transfer, progress] = await client.getAttributes(transferId, transferRequest, transferProgress);
    if (transfer === undefined || progress === undefined) {
      throw new RequestError(404, "Transfer not found");
    }
    send(response, 200, { transferId, ...transfer, ...progress });
    return;
  }
  throw new RequestError(404, "Route not found");
}

async function main(): Promise<void> {
  const warehouseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!warehouseUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT must be an integer from 0 to 65535");
  }

  const flow = new WarehouseTransferFlow(new Warehouse(warehouseUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: resolve(".dex-cache"), maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  const server = createServer((request, response) => {
    handle(request, response, client, flow).catch((error: unknown) => {
      if (error instanceof RequestError) {
        send(response, error.status, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "That transferId already belongs to a different request" });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Transfer not found" });
      } else {
        console.error(error);
        send(response, error instanceof DexServiceError ? 503 : 500, { error: "Unable to process request" });
      }
    });
  });

  const stop = async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  };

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
    const address = server.address();
    if (address && typeof address !== "string") {
      console.log(`Warehouse controller listening on http://127.0.0.1:${address.port}`);
    }
  } catch (error) {
    await stop();
    throw error;
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    stop().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
