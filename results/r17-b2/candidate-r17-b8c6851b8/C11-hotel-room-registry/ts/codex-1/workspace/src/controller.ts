import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AttributeMatch, Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute, LongPollTimeoutError,
  Registry, RequestTimeoutError, RpcLockConflictError, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  editRoom, InvalidInput, registration, revision, roomFlowId, roomId, sameRegistration,
  type EditRoom, type Registration, type RoomSnapshot,
} from "./model.js";
import { registrationRequest, RoomFlow, roomRevision, roomState } from "./room-flow.js";
import { RoomServices } from "./services.js";

const taskQueue = "hotel-room-state";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function isWaitTimeout(error: unknown): boolean {
  return error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError;
}

class Rooms {
  constructor(
    private readonly client: Client,
    private readonly flow: RoomFlow,
    private readonly attributeStore: string | undefined,
  ) {}

  async register(request: Registration): Promise<RoomSnapshot> {
    const id = roomFlowId(request);
    try {
      await this.client.startFlow(this.flow, id, undefined, {
        attributes: [InitialAttribute.of(registrationRequest, request)],
        idReusePolicy: IdReusePolicy.DISALLOW,
        taskQueue,
        configOverride: this.attributeStore ? { attributeStoreNames: [this.attributeStore] } : undefined,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const [original, state, storedRevision] = await this.client.getAttributes(
        id, registrationRequest, roomState, roomRevision,
      );
      if (!original || !sameRegistration(original, request)) {
        throw new HttpError(409, "This room was registered with different details");
      }
      if (state && storedRevision !== undefined) return { ...state, revision: Number(storedRevision) };
    }

    try {
      await this.client.waitForAttributeMatch(id, roomRevision, AttributeMatch.greaterThan(0n), {
        requestTimeoutMs: 20_000,
      });
    } catch (error) {
      if (!isWaitTimeout(error)) throw error;
      // The commit may have landed at the deadline.
    }
    return this.read(id);
  }

  async read(id: string): Promise<RoomSnapshot> {
    const [state, storedRevision] = await this.client.getAttributes(id, roomState, roomRevision);
    if (!state || storedRevision === undefined) {
      throw new HttpError(503, "Registration is pending. Try again.");
    }
    return { ...state, revision: Number(storedRevision) };
  }

  async changeSince(id: string, after: number): Promise<RoomSnapshot | undefined> {
    const current = await this.read(id);
    if (current.revision > after) return current;
    if (current.revision < after) throw new HttpError(409, "Revision is ahead of the room. Reload and try again.");

    try {
      // This predicate also matches a commit made between the read and the start of the wait.
      await this.client.waitForAttributeMatch(id, roomRevision, AttributeMatch.greaterThan(BigInt(after)), {
        requestTimeoutMs: 25_000,
      });
    } catch (error) {
      if (!isWaitTimeout(error)) throw error;
    }

    const latest = await this.read(id);
    if (latest.revision > after) return latest;
    return undefined;
  }

  edit(id: string, input: EditRoom) {
    return this.client.invokeRPC(this.flow.editRoom, id, input);
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 32_768) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new InvalidInput("Expected a JSON request body");
  }
}

function send(response: ServerResponse, status: number, data?: unknown): void {
  if (response.destroyed) return;
  response.setHeader("Cache-Control", "no-store");
  if (data === undefined) {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function sendError(response: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) return send(response, error.status, { error: error.message });
  if (error instanceof InvalidInput || error instanceof URIError) {
    return send(response, 400, { error: error.message });
  }
  if (error instanceof FlowNotFoundError) return send(response, 404, { error: "Room not found" });
  if (error instanceof RpcLockConflictError) {
    return send(response, 409, { error: "Room is busy. Reload it and try again." });
  }
  if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
    return send(response, 409, { error: "Room is unavailable. Reload it and try again." });
  }
  console.error(error);
  if (error instanceof DexServiceError) {
    return send(response, 503, { error: "Dex request failed or its outcome is unknown. Reload and try again." });
  }
  send(response, 500, { error: "Internal server error" });
}

async function handle(rooms: Rooms, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const { method } = request;
  if (method === "POST" && url.pathname === "/rooms") {
    return send(response, 200, await rooms.register(registration(await readBody(request))));
  }

  const match = /^\/rooms\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) throw new HttpError(404, "Route not found");
  const id = roomFlowId(roomId(decodeURIComponent(match[1]!), decodeURIComponent(match[2]!)));

  if (method === "PATCH") {
    const result = await rooms.edit(id, editRoom(await readBody(request)));
    if (result.kind === "pending") throw new HttpError(503, "Registration is pending. Try again.");
    if (result.kind === "conflict") {
      return send(response, 409, { error: "Room changed. Reload it and try again.", revision: result.revision });
    }
    return send(response, 200, result.room);
  }
  if (method === "GET") {
    const after = url.searchParams.get("after");
    if (after === null) return send(response, 200, await rooms.read(id));
    if (!/^\d+$/.test(after)) throw new InvalidInput("after must be a room revision");
    const snapshot = await rooms.changeSince(id, revision(Number(after)));
    return snapshot ? send(response, 200, snapshot) : send(response, 204);
  }
  response.setHeader("Allow", "GET, PATCH");
  throw new HttpError(405, "Method not allowed");
}

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const baseUrl = new URL(servicesUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
  }
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";

  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

  const flow = new RoomFlow(new RoomServices(baseUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache", maxBytes: 64 << 20 });
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { taskQueue, maxConcurrentTasks: 8, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const rooms = new Rooms(client, flow, process.env.DEX_ROOM_ATTRIBUTE_STORE);
  const server = createServer((request, response) => {
    handle(rooms, request, response).catch((error: unknown) => sendError(response, error));
  });

  let shutdown: Promise<void> | undefined;
  function stop(): Promise<void> {
    shutdown ??= (async () => {
      server.close();
      server.closeAllConnections();
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
        }
      }
    })();
    return shutdown;
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, process.env.HOST ?? "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }

  function onSignal(): void {
    stop().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  server.on("error", onSignal);
  console.log("Room controller listening", server.address());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
