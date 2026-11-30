import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DexServiceError,
  FlowAlreadyStartedError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { InvalidTransferError, parseTransfer } from "./transfer.js";
import {
  initialProgress,
  transferFlowId,
  transferProgress,
  transferRequest,
} from "./warehouse-transfer-flow.js";
import type { WarehouseTransferFlow } from "./warehouse-transfer-flow.js";

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

class InvalidRequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Leave the connection open long enough to send a 413 if the body is too large.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 64 * 1024) {
      request.resume();
      throw new InvalidRequestError(413, "Request body exceeds 64 KiB");
    }
    chunks.push(buffer);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidRequestError(400, "Expected a valid JSON request body");
  }
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createTransferController(client: Client, flow: WarehouseTransferFlow) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "").split("?", 1)[0];
    if (request.method === "POST" && path === "/transfers") {
      const body = await readJson(request);
      const transfer = parseTransfer(body);
      const suppliedId = (body as { transferId?: unknown }).transferId;
      const transferId = suppliedId === undefined ? randomUUID() : suppliedId;
      if (typeof transferId !== "string" || !idPattern.test(transferId)) {
        throw new InvalidRequestError(400, "transferId must be a 1–80 character URL-safe identifier");
      }

      const requestId = createHash("sha256").update(JSON.stringify(transfer)).digest("hex");
      try {
        await client.startFlow(flow, transferFlowId(transferId), transfer, {
          requestId,
          idReusePolicy: IdReusePolicy.DISALLOW,
          ignoreAlreadyStarted: true,
          attributes: [
            InitialAttribute.of(transferRequest, transfer),
            InitialAttribute.of(transferProgress, initialProgress),
          ],
        });
      } catch (error) {
        if (error instanceof FlowAlreadyStartedError) throw error;
        if (error instanceof DexServiceError) {
          // Preserve the generated ID too, so an uncertain start can be retried safely.
          sendJson(response, 503, { transferId, error: "Dex could not confirm the start. Retry with this transferId and the same request." });
          return;
        }
        throw error;
      }

      response.setHeader("Location", `/transfers/${transferId}`);
      sendJson(response, 202, { transferId });
      return;
    }

    const id = path?.match(/^\/transfers\/([^/]+)$/)?.[1];
    if (request.method === "GET" && id && idPattern.test(id)) {
      const [transfer, progress] = await client.getAttributes(
        transferFlowId(id), transferRequest, transferProgress,
      );
      if (!transfer || !progress) {
        throw new Error("Transfer is missing its initial Dex attributes");
      }
      sendJson(response, 200, { transferId: id, ...transfer, ...progress });
      return;
    }

    sendJson(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof InvalidRequestError) {
        sendJson(response, error.status, { error: error.message });
      } else if (error instanceof InvalidTransferError) {
        sendJson(response, 400, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        sendJson(response, 404, { error: "Transfer not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        sendJson(response, 409, { error: "This transferId belongs to a different request" });
      } else if (error instanceof DexServiceError) {
        sendJson(response, 503, { error: "Dex is unavailable. Retry the status read." });
      } else {
        console.error(error);
        sendJson(response, 500, { error: "Internal server error" });
      }
    });
  });
}
