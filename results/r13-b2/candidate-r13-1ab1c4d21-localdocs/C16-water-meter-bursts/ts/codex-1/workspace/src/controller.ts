import { setTimeout as delay } from "node:timers/promises";
import { status } from "@grpc/grpc-js";
import {
  DexServiceError,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  InitialAttribute,
  RequestTimeoutError,
  type Client,
} from "@superdurable/dex";
import { firstSequence, progress, type MeterReadingsFlow, type Reading } from "./meter-flow.js";
import { emptyProgress, meterFlowId, type Acceptance, type MeterProgress } from "./readings.js";

export class MeterController {
  // Entries exist only while this process is admitting a meter's submissions.
  private readonly pending = new Map<string, Promise<void>>();

  public constructor(
    private readonly client: Client,
    private readonly flow: MeterReadingsFlow,
    private readonly stopping: AbortSignal,
  ) {}

  public accept(reading: Reading): Promise<Acceptance> {
    const flowId = meterFlowId(reading.meter_id);
    const previous = this.pending.get(flowId) ?? Promise.resolve();
    const admission = previous.then(() => this.admit(flowId, reading));
    const tail = admission.then(() => {}, () => {});
    this.pending.set(flowId, tail);
    void tail.then(() => {
      if (this.pending.get(flowId) === tail) this.pending.delete(flowId);
    });
    return admission;
  }

  public async readProgress(meterId: string): Promise<MeterProgress | undefined> {
    try {
      const [current] = await this.client.getAttributes(meterFlowId(meterId), progress);
      return current ?? emptyProgress;
    } catch (error) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  private async admit(flowId: string, reading: Reading): Promise<Acceptance> {
    let waitMs = 25;
    for (;;) {
      this.stopping.throwIfAborted();
      try {
        return await this.enqueueOrStart(flowId, reading);
      } catch (error) {
        if (!isRetryableAdmission(error)) throw error;
        await delay(waitMs, undefined, { signal: this.stopping });
        waitMs = Math.min(waitMs * 2, 1_000);
      }
    }
  }

  private async enqueueOrStart(flowId: string, reading: Reading): Promise<Acceptance> {
    // Try replaying a previous successful enqueue before starting a successor.
    try {
      return await this.client.invokeRPCWithOptions(this.flow.enqueueReading, flowId, reading, {
        requestId: `enqueue:${reading.sequence}`,
      });
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError)) {
        throw error;
      }
    }

    const runId = await this.client.startFlow(this.flow, flowId, reading, {
      idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      requestId: `start:${reading.sequence}`,
      ignoreAlreadyStarted: true,
      attributes: [
        InitialAttribute.of(firstSequence, reading.sequence),
        InitialAttribute.of(progress, emptyProgress),
      ],
    });
    return { flow_id: flowId, run_id: runId };
  }
}

function isRetryableAdmission(error: unknown): boolean {
  if (
    error instanceof FlowAlreadyStartedError ||
    error instanceof FlowClosingError ||
    error instanceof RequestTimeoutError
  ) return true;

  return error instanceof DexServiceError && (
    error.code === status.UNAVAILABLE ||
    error.code === status.DEADLINE_EXCEEDED ||
    error.code === status.RESOURCE_EXHAUSTED ||
    error.code === status.ABORTED
  );
}
