import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  AttributeMatch, DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, LongPollTimeoutError, RequestTimeoutError,
  RpcLockConflictError, type Client,
} from "@superdurable/dex";
import { RoomFlow, originalRegistration, revision, roomState } from "./room-flow.js";
import {
  InputError, parseRegistration, parseRevision, parseRoomEdit, parseRoomId,
  registrationFingerprint, roomFlowId, type Registration, type RoomState,
} from "./room.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly currentRevision?: number) {
    super(message);
  }
}

export class RoomController {
  constructor(
    private readonly client: Client,
    private readonly flow: RoomFlow,
  ) {}

  createServer() {
    return createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => this.fail(response, error));
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname === "/rooms" && request.method === "POST") {
      const registration = parseRegistration(await readBody(request));
      send(response, 200, await this.register(registration));
      return;
    }

    if (url.pathname !== "/rooms/state" && url.pathname !== "/rooms/watch") {
      throw new HttpError(404, "Endpoint not found.");
    }
    const id = roomFlowId(parseRoomId(url.searchParams.get("hotelCode"), url.searchParams.get("roomNumber")));
    if (url.pathname === "/rooms/watch" && request.method === "GET") {
      const raw = url.searchParams.get("after");
      if (raw === null || !/^\d+$/.test(raw)) throw new InputError("after must be a nonnegative integer.");
      const after = parseRevision(Number(raw), "after", 0);
      try {
        await this.client.waitForAttributeMatch(id, revision, AttributeMatch.greaterThan(BigInt(after)), {
          requestTimeoutMs: 25_000,
        });
      } catch (error) {
        if (!(error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError)) throw error;
        response.writeHead(204, { "cache-control": "no-store" }).end();
        return;
      }
      // Use the revision on this snapshot as the next watch cursor. It may be newer than the match.
      send(response, 200, await this.read(id));
      return;
    }

    if (url.pathname === "/rooms/state" && request.method === "GET") {
      send(response, 200, await this.read(id));
      return;
    }

    if (url.pathname === "/rooms/state" && request.method === "PATCH") {
      const edit = parseRoomEdit(await readBody(request));
      const result = await this.client.invokeRPC(this.flow.updateRoom, id, edit);
      if (result.kind === "pending") throw new HttpError(409, "Registration is pending. Try again.");
      if (result.kind === "stale") {
        throw new HttpError(409, "The room has changed. Refresh it and try again.", result.revision);
      }
      send(response, 200, result.room);
      return;
    }

    response.setHeader("allow", url.pathname === "/rooms/watch" ? "GET" : "GET, PATCH");
    throw new HttpError(405, "Method not allowed.");
  }

  private async register(registration: Registration): Promise<RoomState> {
    const id = roomFlowId(registration);
    const fingerprint = registrationFingerprint(registration);
    try {
      await this.client.startFlow(this.flow, id, registration, {
        requestId: fingerprint,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(originalRegistration, fingerprint)],
        configOverride: { attributeStoreNames: ["rooms"] },
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const [original] = await this.client.getAttributes(id, originalRegistration);
      if (original !== fingerprint) {
        throw new HttpError(409, "This room was registered with different details.");
      }
    }

    try {
      await this.client.waitForAttributeMatch(id, revision, AttributeMatch.greaterThan(0n), {
        requestTimeoutMs: 25_000,
      });
    } catch (error) {
      if (!(error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError)) throw error;
      throw new HttpError(503, "Registration is pending. Retry with the same details.");
    }
    return this.read(id);
  }

  private async read(id: string): Promise<RoomState> {
    const [room] = await this.client.getAttributes(id, roomState);
    if (!room) throw new HttpError(404, "Room registration is pending.");
    return room;
  }

  private fail(response: ServerResponse, error: unknown): void {
    if (response.destroyed) return;
    if (error instanceof HttpError) {
      send(response, error.status, { error: error.message, currentRevision: error.currentRevision });
    } else if (error instanceof InputError) {
      send(response, 400, { error: error.message });
    } else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
      send(response, 404, { error: "Room not found or unavailable." });
    } else if (error instanceof RpcLockConflictError) {
      send(response, 409, { error: "Another change is in progress. Refresh the room and try again." });
    } else {
      console.error(error);
      if (error instanceof DexServiceError) {
        send(response, 503, { error: "Room service unavailable. Refresh the room and try again." });
      } else {
        send(response, 500, { error: "Internal server error." });
      }
    }
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 64 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(data);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InputError("Invalid JSON request body.");
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  }).end(JSON.stringify(body));
}
