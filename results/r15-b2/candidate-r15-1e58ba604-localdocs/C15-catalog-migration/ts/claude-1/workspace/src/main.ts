import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, FlowAlreadyStartedError, Registry, Worker, openBlobCache } from "@superdurable/dex";
import {
  CatalogMigrationFlow, migrationStatus, recordsRead, recordsWritten, type MigrationInput,
} from "./migration-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const httpPort = Number(process.env.PORT ?? 8080);

const flow = new CatalogMigrationFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "catalog-migration-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress });

const flowIdOf = (migrationNumber: string) => `catalog-migration-${migrationNumber}`;

// Controller. User actions:
//   POST /migrations                {"migrationNumber":"7","branchId":"north"}  -> start (idempotent per number)
//   GET  /migrations/:number                                                    -> status, records read/written
// Responses are JSON.
const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "POST" && url.pathname === "/migrations") {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw) as Partial<MigrationInput>;
      if (body.migrationNumber === undefined || !body.branchId) return send(400, { error: "migrationNumber and branchId are required" });
      const input: MigrationInput = { migrationNumber: String(body.migrationNumber), branchId: body.branchId };
      try {
        await client.startFlow(flow, flowIdOf(input.migrationNumber), input, {
          requestId: `start-migration-${input.migrationNumber}`,
          ignoreAlreadyStarted: true,
        });
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) return send(409, { error: "migration number already used" });
        throw error;
      }
      return send(202, { migrationNumber: input.migrationNumber, flowId: flowIdOf(input.migrationNumber) });
    }
    const match = /^\/migrations\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && match) {
      const migrationNumber = decodeURIComponent(match[1]);
      const [status, read, written] = await client.getAttributes(flowIdOf(migrationNumber), migrationStatus, recordsRead, recordsWritten);
      return send(200, { migrationNumber, status: status ?? "starting", recordsRead: read ?? 0, recordsWritten: written ?? 0 });
    }
    send(404, { error: "not found" });
  } catch (error) {
    const name = (error as Error).constructor.name;
    send(name.includes("NotFound") ? 404 : 500, { error: String((error as Error).message ?? error) });
  }
});
server.listen(httpPort, () => console.log(`controller on :${httpPort}, dex ${serverAddress}`));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
