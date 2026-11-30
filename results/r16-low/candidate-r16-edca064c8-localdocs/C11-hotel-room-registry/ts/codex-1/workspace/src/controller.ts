import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AttributeMatch, DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, LongPollTimeoutError, RequestTimeoutError,
  RpcLockConflictError, type Client,
} from "@superdurable/dex";
import type { RoomFlow } from "./room-flow.js";
import {
  InputError, parseRegistration, parseUpdate, revisionNumber, roomFlowId, roomIdentity,
  sameRegistration, type Registration, type RoomSnapshot, type RoomUpdate,
} from "./room.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const waitTimedOut = (error: unknown) =>
  error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError;

export class RoomController {
  constructor(
    private readonly client: Client,
    private readonly flow: RoomFlow,
    private readonly attributeStore?: string,
  ) {}

  async register(details: Registration): Promise<RoomSnapshot> {
    const flowId = roomFlowId(details);
    try {
      await this.client.startFlow(this.flow, flowId, undefined, {
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(this.flow.registration, details)],
        configOverride: this.attributeStore ? { attributeStoreNames: [this.attributeStore] } : undefined,
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }

    const [original, state, revision] = await this.client.getAttributes(
      flowId, this.flow.registration, this.flow.room, this.flow.revision,
    );
    if (!original || !sameRegistration(original, details)) {
      throw new HttpError(409, "This room was registered with different details");
    }
    if (state && revision !== undefined) return { ...state, revision: revision.toString() };

    try {
      await this.waitForChange(flowId, 0n);
    } catch (error) {
      if (!waitTimedOut(error)) throw error;
    }
    const saved = await this.read(flowId);
    if (!saved) throw new HttpError(503, "Registration is pending. Retry with the same details");
    return saved;
  }

  private async read(flowId: string): Promise<RoomSnapshot | undefined> {
    const [state, revision] = await this.client.getAttributes(flowId, this.flow.room, this.flow.revision);
    if (state && revision !== undefined) return { ...state, revision: revision.toString() };
  }

  private waitForChange(flowId: string, after: bigint) {
    return this.client.waitForAttributeMatch(
      flowId, this.flow.revision, AttributeMatch.greaterThan(after), { requestTimeoutMs: 25_000 },
    );
  }

  async get(flowId: string, after?: bigint): Promise<RoomSnapshot | undefined> {
    if (after === undefined) {
      const state = await this.read(flowId);
      if (!state) throw new HttpError(409, "Registration is pending. Try again");
      return state;
    }
    try {
      await this.waitForChange(flowId, after);
    } catch (error) {
      if (!waitTimedOut(error)) throw error;
    }
    const current = await this.read(flowId);
    if (current && revisionNumber(current.revision) > after) return current;
  }

  async update(flowId: string, update: RoomUpdate): Promise<RoomSnapshot> {
    try {
      const result = await this.client.invokeRPC(this.flow.updateRoom, flowId, update);
      if (result.kind === "applied") return result.room;
      if (result.kind === "pending") throw new HttpError(409, "Registration is pending. Try again");
      throw new HttpError(409, "The room has changed. Reload it and try again");
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        throw new HttpError(409, "Another room change is in progress. Reload it and try again");
      }
      throw error;
    }
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const target = request.url ?? "/";
      const queryStart = target.indexOf("?");
      const path = queryStart === -1 ? target : target.slice(0, queryStart);
      if (path === "/rooms" && request.method === "POST") {
        return send(response, 200, await this.register(parseRegistration(await readJson(request))));
      }
      const [leading, root, hotel, number, ...additional] = path.split("/");
      if (leading !== "" || root !== "rooms" || !hotel || !number || additional.length > 0) {
        throw new HttpError(404, "Unknown route");
      }
      const flowId = roomFlowId(roomIdentity(decodeURIComponent(hotel), decodeURIComponent(number)));
      if (request.method === "GET") {
        const query = new URLSearchParams(queryStart === -1 ? "" : target.slice(queryStart + 1));
        const after = query.get("afterRevision");
        const snapshot = await this.get(flowId, after === null ? undefined : revisionNumber(after));
        return snapshot ? send(response, 200, snapshot) : send(response, 204);
      }
      if (request.method === "PATCH") {
        const update = parseUpdate(await readJson(request));
        return send(response, 200, await this.update(flowId, update));
      }
      throw new HttpError(405, "Method not allowed");
    } catch (error) {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof InputError || error instanceof URIError || error instanceof SyntaxError) {
        return send(response, 400, { error: error.message });
      }
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "Room unavailable" });
      }
      if (error instanceof DexServiceError) {
        console.error("Dex request failed", error.operation, error.flowId, error.code, error.subStatus);
        return send(response, 503, { error: "Dex could not confirm the request. Reload or retry" });
      }
      console.error("Controller request failed", error);
      return send(response, 500, { error: "Request failed" });
    }
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 65_536) {
      request.resume();
      throw new HttpError(413, "JSON body is too large");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (response.destroyed) return;
  response.setHeader("cache-control", "no-store");
  if (body !== undefined) response.setHeader("content-type", "application/json");
  response.writeHead(status);
  response.end(body === undefined ? undefined : JSON.stringify(body));
}
