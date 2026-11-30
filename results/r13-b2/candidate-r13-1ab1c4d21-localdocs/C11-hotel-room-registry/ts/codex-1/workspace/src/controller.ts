import {
  AttributeMatch, type Client, DexServiceError, FlowAlreadyStartedError,
  FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, LongPollTimeoutError, RequestTimeoutError,
  RpcLockConflictError,
} from "@superdurable/dex";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import {
  type HotelRoom, registrationDetails, roomRevision, roomState,
} from "./room-flow.js";
import { InvalidInput, digest, edit, flowId, registration, revision, roomId } from "./room.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 32_768) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidInput("Expected a valid JSON request body");
  }
}

function reply(response: ServerResponse, status: number, value?: unknown): void {
  response.setHeader("Cache-Control", "no-store");
  response.statusCode = status;
  if (value !== undefined) {
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify(value));
  } else {
    response.end();
  }
}

export function roomController(client: Client, flow: HotelRoom, attributeStore?: string) {
  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && url.pathname === "/rooms") {
      const input = registration(await jsonBody(request));
      const id = flowId(input);
      try {
        await client.startFlow(flow, id, undefined, {
          idReusePolicy: IdReusePolicy.DISALLOW,
          requestId: `registration-${digest(input)}`,
          ignoreAlreadyStarted: true,
          attributes: [InitialAttribute.of(registrationDetails, input)],
          configOverride: { attributeStoreNames: attributeStore ? [attributeStore] : [] },
        });
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
      }

      let [original, state] = await client.getAttributes(id, registrationDetails, roomState);
      if (!original || digest(original) !== digest(input)) {
        throw new HttpError(409, "Room was registered with different details");
      }

      if (!state) {
        try {
          await client.waitForAttributeMatch(id, roomRevision, AttributeMatch.greaterThan(0), {
            requestTimeoutMs: 30_000,
          });
        } catch (error) {
          if (error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError) {
            throw new HttpError(503, "Registration is still pending. Retry with the same details.");
          }
          throw error;
        }
        [state] = await client.getAttributes(id, roomState);
      }
      if (!state) throw new HttpError(503, "Room registration is unavailable. Try again.");
      reply(response, 200, state);
      return;
    }

    const path = /^\/rooms\/([^/]+)\/([^/]+)(\/changes)?$/.exec(url.pathname);
    if (!path) throw new HttpError(404, "Route not found");
    const id = flowId(roomId(decodeURIComponent(path[1]), decodeURIComponent(path[2])));

    if (request.method === "GET" && path[3]) {
      const after = url.searchParams.get("after");
      if (after === null || !/^\d+$/.test(after)) throw new InvalidInput("Supply an after revision");
      const cursor = revision(Number(after), 0);
      try {
        await client.waitForAttributeMatch(id, roomRevision, AttributeMatch.greaterThan(cursor), {
          requestTimeoutMs: 15_000,
        });
      } catch (error) {
        if (error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError) {
          reply(response, 204);
          return;
        }
        throw error;
      }
    } else if (request.method === "PATCH" && !path[3]) {
      const input = edit(await jsonBody(request));
      const key = request.headers["idempotency-key"];
      if (key !== undefined && (typeof key !== "string" || !key.trim() || key.length > 128)) {
        throw new InvalidInput("Invalid Idempotency-Key");
      }
      const result = await client.invokeRPCWithOptions(flow.editRoom, id, input, {
        requestId: key === undefined ? undefined : `edit-${digest([key, input])}`,
      });
      if (result.outcome === "registering") {
        throw new HttpError(409, "Registration is still pending. Try again.");
      }
      if (result.outcome === "stale") {
        reply(response, 409, { error: "Room changed. Refresh and try again.", ...result });
        return;
      }
      reply(response, 200, result.state);
      return;
    } else if (request.method !== "GET" || path[3]) {
      response.setHeader("Allow", path[3] ? "GET" : "GET, PATCH");
      throw new HttpError(405, "Method not allowed");
    }

    const [state] = await client.getAttributes(id, roomState);
    if (!state) throw new HttpError(404, "Room registration has not completed");
    reply(response, 200, state);
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof HttpError) return reply(response, error.status, { error: error.message });
      if (error instanceof InvalidInput || error instanceof URIError) {
        return reply(response, 400, { error: error.message });
      }
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return reply(response, 404, { error: "No active room record was found" });
      }
      if (error instanceof RpcLockConflictError) {
        return reply(response, 409, { error: "Room is being changed. Refresh and try again." });
      }
      if (error instanceof FlowClosingError) {
        return reply(response, 503, { error: "Room is temporarily unavailable. Try again." });
      }
      console.error(error);
      if (error instanceof DexServiceError) {
        return reply(response, 503, { error: "Dex request failed. Refresh or retry the same request." });
      }
      return reply(response, 500, { error: "Unexpected server error" });
    });
  });
}
