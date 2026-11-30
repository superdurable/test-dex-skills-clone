import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { status } from "@grpc/grpc-js";
import {
  Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute,
} from "@superdurable/dex";
import { admitted, progress, WaterMeterReadings } from "./meter-flow.js";
import type { Reading } from "./meter-flow.js";
import { meterFlowId, parseReading, validMeterId } from "./reading.js";

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

export class MeterController {
  private readonly admissions = new Map<string, Promise<void>>();

  constructor(
    private readonly client: Client,
    private readonly flow: WaterMeterReadings,
    private readonly shutdownSignal: AbortSignal,
  ) {}

  async receive(reading: Reading) {
    const flowId = meterFlowId(reading.meter_id);
    const previous = this.admissions.get(flowId) ?? Promise.resolve();
    const operation = previous.then(() => this.admit(flowId, reading));
    const tail = operation.then(() => {}, () => {});
    this.admissions.set(flowId, tail);
    try {
      await operation;
      return { meter_id: reading.meter_id, sequence: reading.sequence, flow_id: flowId };
    } finally {
      if (this.admissions.get(flowId) === tail) this.admissions.delete(flowId);
    }
  }

  async getProgress(meterId: string) {
    const flowId = meterFlowId(meterId);
    // The client reads the latest run. Verify that it stayed the same across both reads.
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await this.client.describeFlow(flowId);
      const [current] = await this.client.getAttributes(flowId, progress);
      const after = await this.client.describeFlow(flowId);
      if (before.runId === after.runId && before.status === after.status) {
        return {
          meter_id: meterId,
          flow_id: flowId,
          run_id: after.runId,
          status: after.status,
          completed: current?.completed ?? 0,
          last_completed_sequence: current?.lastCompletedSequence ?? null,
        };
      }
    }
    throw new HttpError(503, "Meter run changed during the read. Retry the request.");
  }

  private async admit(flowId: string, reading: Reading): Promise<void> {
    const sequence = String(reading.sequence);
    let backoffMs = 10;

    // Keep this reading at the head of the meter's admission queue during transient failures.
    while (!this.shutdownSignal.aborted) {
      try {
        if (await this.hasReceipt(flowId, sequence)) return;
        try {
          await this.client.startFlow(this.flow, flowId, reading, {
            idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            requestId: `start:${sequence}`,
            ignoreAlreadyStarted: true,
            attributes: [
              InitialAttribute.mapValue(admitted, sequence, true),
              InitialAttribute.of(progress, { completed: 0 }),
            ],
          });
        } catch (error) {
          if (!(error instanceof FlowAlreadyStartedError)) throw error;
          await this.client.invokeRPCWithOptions(this.flow.submitReading, flowId, reading, {
            requestId: `submit:${sequence}`,
            loadAttributeMapInstances: [admitted.load(sequence)],
          });
        }
        return;
      } catch (error) {
        if (!retryableAdmissionError(error)) throw error;
        await delay(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 500);
      }
    }
    throw new HttpError(503, "Acceptance unconfirmed during shutdown. Retry the same reading.");
  }

  private async hasReceipt(flowId: string, sequence: string): Promise<boolean> {
    try {
      const [receipt] = await this.client.getAttributes(flowId, admitted.instance(sequence));
      return receipt === true;
    } catch (error) {
      if (error instanceof FlowNotFoundError) return false;
      throw error;
    }
  }
}

function retryableAdmissionError(error: unknown): boolean {
  return error instanceof FlowClosingError
    || error instanceof FlowNotActiveOrNotFoundError
    || error instanceof FlowNotFoundError
    || (error instanceof DexServiceError && (
      error.code === status.UNAVAILABLE
      || error.code === status.DEADLINE_EXCEEDED
      || error.code === status.RESOURCE_EXHAUSTED
      || error.code === status.ABORTED
    ));
}

async function readReading(request: IncomingMessage): Promise<Reading> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= 16_384) chunks.push(chunk);
  }
  if (bytes > 16_384) throw new HttpError(413, "Reading body exceeds 16 KiB");
  try {
    return parseReading(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new HttpError(400, "Expected JSON with meter_id, integer sequence, and numeric volume_liters");
  }
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown): void {
  response.writeHead(statusCode, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

export function createControllerServer(controller: MeterController) {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "POST" && url.pathname === "/readings") {
        const reading = await readReading(request);
        sendJson(response, 202, await controller.receive(reading));
        return;
      }
      if (request.method === "GET" && url.pathname === "/meters/progress") {
        const meterId = url.searchParams.get("meter_id");
        if (!validMeterId(meterId)) throw new HttpError(400, "Invalid meter ID");
        sendJson(response, 200, await controller.getProgress(meterId));
        return;
      }
      throw new HttpError(404, "Route not found");
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.statusCode, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        sendJson(response, 404, { error: "No retained run for this meter" });
      } else {
        console.error("Controller request failed", error);
        const statusCode = error instanceof DexServiceError ? 503 : 500;
        sendJson(response, statusCode, { error: "Request unconfirmed. Retry with the same input." });
      }
    }
  });
}
