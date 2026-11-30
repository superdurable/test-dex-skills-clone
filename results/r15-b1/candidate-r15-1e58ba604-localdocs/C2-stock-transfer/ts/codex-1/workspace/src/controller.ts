import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DexServiceError, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute } from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { initialState, InvalidTransfer, parseTransfer, validTransferId } from "./transfer.js";
import type { Transfer } from "./transfer.js";
import { transferState } from "./transfer-flow.js";
import type { WarehouseTransferFlow } from "./transfer-flow.js";

const MAX_BODY_BYTES = 16_384;

async function readTransfer(request: IncomingMessage, transferId: string): Promise<Transfer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new InvalidTransfer("Transfer body exceeds 16 KiB.");
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidTransfer("Expected a JSON transfer object.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new InvalidTransfer("Expected a JSON transfer object.");
  }
  return parseTransfer({ ...body, transferId });
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createController(client: Client, flow: WarehouseTransferFlow) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const [, transferId] = /^\/transfers\/([^/?]+)(?:\?.*)?$/.exec(request.url ?? "") ?? [];
    if (!transferId) return send(response, 404, { error: "Route not found." });
    if (!validTransferId(transferId)) return send(response, 400, { error: "Invalid transfer ID." });
    const flowId = `warehouse-transfer-${transferId}`;

    if (request.method === "PUT") {
      const transfer = await readTransfer(request, transferId);
      const requestId = createHash("sha256").update(JSON.stringify(transfer)).digest("hex");
      const runId = await client.startFlow(flow, flowId, transfer, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(transferState, initialState)],
      });
      response.setHeader("Location", `/transfers/${transferId}`);
      return send(response, 202, { transferId, runId });
    }

    if (request.method === "GET") {
      const [state] = await client.getAttributes(flowId, transferState);
      if (!state) throw new Error("Transfer status is missing.");
      return send(response, 200, { transferId, ...state });
    }

    response.setHeader("Allow", "GET, PUT");
    send(response, 405, { error: "Method not allowed." });
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof InvalidTransfer) return send(response, 400, { error: error.message });
      if (error instanceof FlowNotFoundError) return send(response, 404, { error: "Transfer not found." });
      if (error instanceof FlowAlreadyStartedError) {
        return send(response, 409, { error: "Transfer ID already belongs to a different request." });
      }
      console.error(error);
      if (error instanceof DexServiceError) {
        return send(response, 503, { error: "Dex could not confirm the request. Retry with the same transfer ID and fields." });
      }
      send(response, 500, { error: "Unable to process the request." });
    });
  });
}
