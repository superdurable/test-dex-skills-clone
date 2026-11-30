import {
  Client, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy,
} from "@superdurable/dex";
import { MeterReadingFlow, meterFlowId, progressAttributes, type Progress } from "./meter-flow.js";
import type { Reading } from "./services.js";

/** Controller: the only code the gateway talks to. */
export class MeterController {
  public constructor(private readonly client: Client, private readonly flow: MeterReadingFlow) {}

  /**
   * Accepts one reading (idempotent per meter+sequence). Resolves when Dex has stored it, not when handled.
   * Starts the meter's Flow if none is running, otherwise queues the reading on the running one.
   */
  public async submitReading(reading: Reading): Promise<void> {
    const flowId = meterFlowId(reading.meterId);
    const key = `${reading.meterId}:${reading.sequence}`;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await this.client.startFlow(this.flow, flowId, { reading }, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          requestId: `start:${key}`,
          ignoreAlreadyStarted: true,
        });
        return;
      } catch (error: unknown) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
      }
      // A run is active (or just closing): publish to it.
      try {
        await this.client.invokeRPCWithOptions(this.flow.addReading, flowId, reading, { requestId: `publish:${key}` });
        return;
      } catch (error: unknown) {
        // The run closed between the two calls: loop and start a new one.
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
    throw new Error(`reading ${key} not confirmed; send it again`);
  }

  /** Progress of the meter's current (or latest) run; undefined when the meter never sent a reading. */
  public async getProgress(meterId: string): Promise<Progress | undefined> {
    const flowId = meterFlowId(meterId);
    try {
      return await this.client.invokeRPC(this.flow.getProgress, flowId);
    } catch (error: unknown) {
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowNotFoundError)) throw error;
    }
    // Run closed: committed Attributes stay readable while the run is retained.
    try {
      const [done, leaks, last] = await this.client.getAttributes(
        flowId, progressAttributes.doneCount, progressAttributes.leakCount, progressAttributes.lastSequence);
      return { done: done ?? 0, pending: 0, lastSequence: last ?? 0, leaksSuspected: leaks ?? 0 };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}
