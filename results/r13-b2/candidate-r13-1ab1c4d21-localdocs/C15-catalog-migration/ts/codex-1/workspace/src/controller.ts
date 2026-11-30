import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, type Client,
} from "@superdurable/dex";
import {
  migrationIdentity, readProgress, recordsWritten, type CatalogMigration, type MigrationIdentity,
} from "./migration.js";

const migrationNumberPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const migrationPath = /^\/migrations\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

class InvalidRequest extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readStartRequest(request: IncomingMessage): Promise<MigrationIdentity> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 8_192) {
      request.resume();
      throw new InvalidRequest(413, "Request body is too large");
    }
    chunks.push(bytes);
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidRequest(400, "Expected a JSON request body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new InvalidRequest(400, "Expected a JSON object");
  }
  const { migrationNumber, branchId } = body as Record<string, unknown>;
  if (typeof migrationNumber !== "string" || !migrationNumberPattern.test(migrationNumber)) {
    throw new InvalidRequest(400, "Invalid migration number");
  }
  if (typeof branchId !== "string" || branchId.length === 0 || branchId.length > 128 ||
      branchId !== branchId.trim() || !branchId.isWellFormed() || branchId === "." || branchId === "..") {
    throw new InvalidRequest(400, "Invalid branch ID");
  }
  return { migrationNumber, branchId };
}

function flowIdFor(migrationNumber: string): string {
  return `catalog-migration-${migrationNumber}`;
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export function createMigrationController(client: Client, flow: CatalogMigration) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?", 1)[0] ?? "";
    if (request.method === "POST" && path === "/migrations") {
      const identity = await readStartRequest(request);
      const flowId = flowIdFor(identity.migrationNumber);
      const requestId = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      const runId = await client.startFlow(flow, flowId, undefined, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(migrationIdentity, identity)],
      });
      response.setHeader("Location", `/migrations/${identity.migrationNumber}`);
      send(response, 202, { ...identity, flowId, runId });
      return;
    }

    const match = migrationPath.exec(path);
    if (request.method === "GET" && match?.[1]) {
      const flowId = flowIdFor(match[1]);
      const info = await client.describeFlow(flowId);
      const [identity, progress, written] = await client.getAttributes(
        flowId, migrationIdentity, readProgress, recordsWritten,
      );
      if (!identity) throw new Error(`Missing identity for ${flowId}`);
      send(response, 200, {
        ...identity,
        flowId,
        runId: info.runId,
        status: info.status,
        exportComplete: progress?.exportComplete ?? false,
        recordsRead: progress?.recordsRead ?? 0,
        recordsWritten: written ?? 0,
      });
      return;
    }

    if (path === "/migrations" || match) {
      response.setHeader("Allow", match ? "GET" : "POST");
      send(response, 405, { error: "Method not allowed" });
      return;
    }
    send(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof InvalidRequest) {
        send(response, error.status, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "This migration number is already assigned" });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Migration not found" });
      } else {
        console.error("Migration controller request failed", error);
        send(response, 500, { error: "Migration request failed" });
      }
    });
  });
}
