import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { status } from "@grpc/grpc-js";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, RequestTimeoutError, RpcLockConflictError,
  type Client, type FlowInfo,
} from "@superdurable/dex";
import { admittedSequences, completedReadings, type MeterReadingsFlow, type Reading } from "./meter-flow.js";
import { parseReading } from "./reading.js";

function meterFlowId(meterId: string): string {
  const digest = createHash("sha256").update(JSON.stringify(meterId)).digest("hex");
  return `water-meter-${digest}`;
}

function canRetryAdmission(error: unknown): boolean {
  if (error instanceof FlowAlreadyStartedError || error instanceof FlowClosingError ||
      error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError ||
      error instanceof RequestTimeoutError || error instanceof RpcLockConflictError) {
    return true;
  }
  return error instanceof DexServiceError && (
    error.code === status.UNAVAILABLE || error.code === status.DEADLINE_EXCEEDED ||
    error.code === status.RESOURCE_EXHAUSTED || error.code === status.ABORTED
  );
}

export class MeterController {
  private readonly admissions = new Map<string, Promise<void>>();

  constructor(
    private readonly client: Client,
    private readonly flow: MeterReadingsFlow,
    private readonly stopping: AbortSignal,
  ) {}

  public async submitReading(input: Reading): Promise<{ runId: string }> {
    const reading = parseReading(input);
    const flowId = meterFlowId(reading.meter_id);
    const previous = this.admissions.get(flowId) ?? Promise.resolve();
    const admission = previous.then(() => this.admit(flowId, reading));
    const tail = admission.then(() => {}, () => {});
    this.admissions.set(flowId, tail);
    try {
      return { runId: await admission };
    } finally {
      if (this.admissions.get(flowId) === tail) {
        this.admissions.delete(flowId);
      }
    }
  }

  public async getMeterState(meterId: string) {
    const flowId = meterFlowId(meterId);
    const run = await this.latestRun(flowId);
    if (!run) {
      return { meter_id: meterId, status: "idle", completed: 0 };
    }
    const [completed] = await this.client.getFlowRunAttributes(flowId, run.runId, completedReadings);
    return { meter_id: meterId, runId: run.runId, status: run.status, completed: completed ?? 0 };
  }

  private async latestRun(flowId: string): Promise<FlowInfo | undefined> {
    try {
      return await this.client.describeFlow(flowId);
    } catch (error) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  private async admit(flowId: string, reading: Reading): Promise<string> {
    const sequence = String(reading.sequence);
    let backoffMs = 25;
    for (;;) {
      this.stopping.throwIfAborted();
      try {
        const run = await this.latestRun(flowId);
        if (run?.status === "running") {
          await this.client.invokeRPCWithOptions(this.flow.enqueueReading, flowId, reading, {
            requestId: `enqueue:${sequence}`,
            loadAttributeMapInstances: [admittedSequences.load(sequence)],
          }, run.runId);
          return run.runId;
        }
        if (run) {
          if (run.status !== "completed") {
            throw new Error(`Meter run ${run.runId} ended with status ${run.status}`);
          }
          const [alreadyAdmitted] = await this.client.getFlowRunAttributes(
            flowId, run.runId, admittedSequences.instance(sequence),
          );
          if (alreadyAdmitted) {
            return run.runId;
          }
        }
        return await this.client.startFlow(this.flow, flowId, reading, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          requestId: `start:${sequence}`,
          ignoreAlreadyStarted: true,
          attributes: [InitialAttribute.mapValue(admittedSequences, sequence, true)],
        });
      } catch (error) {
        if (!canRetryAdmission(error)) {
          throw error;
        }
      }
      await delay(backoffMs, undefined, { signal: this.stopping });
      backoffMs = Math.min(backoffMs * 2, 1_000);
    }
  }
}
