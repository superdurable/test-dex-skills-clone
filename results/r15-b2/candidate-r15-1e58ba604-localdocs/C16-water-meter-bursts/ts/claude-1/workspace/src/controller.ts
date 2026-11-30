import { setTimeout as sleep } from "node:timers/promises";
import {
  Client, FlowClosingError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy,
} from "@superdurable/dex";
import { MeterReadingsFlow, type Progress } from "./meter-flow.js";
import type { Reading } from "./services.js";

export type SubmitOutcome = "accepted" | "unconfirmed";

/**
 * The application's boundary to Dex. One short Flow per meter (Flow ID = meter ID) handles a burst of
 * readings in order and closes itself when nothing is left, so a quiet meter has nothing running.
 */
export class MeterController {
  public constructor(private readonly client: Client, private readonly flow: MeterReadingsFlow) {}

  public static flowId(meterId: string): string {
    return `meter-${meterId}`;
  }

  /**
   * User action: a reading arrives from the gateway. "accepted" means Dex stored it (not that it is handled).
   * Safe to call again for the same reading: the request IDs derive from meter ID and sequence.
   */
  public async submitReading(reading: Reading): Promise<SubmitOutcome> {
    const flowId = MeterController.flowId(reading.meterId);
    const key = `${reading.meterId}:${reading.sequence}`;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        // Starts a run if none is active; carries the reading as its first input.
        await this.client.startFlow(this.flow, flowId, { reading }, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          requestId: `start:${key}`,
          ignoreAlreadyStarted: true,
        });
        return "accepted";
      } catch (error: unknown) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
      }
      // A run is active: append to it.
      try {
        await this.client.invokeRPCWithOptions(this.flow.submitReading, flowId, reading, { requestId: `publish:${key}` });
        return "accepted";
      } catch (error: unknown) {
        // The run closed (or is closing) between the two calls: try the start again.
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          await sleep(Math.min(50 * (attempt + 1), 500));
          continue;
        }
        throw error;
      }
    }
    return "unconfirmed"; // outcome unknown: the gateway sends it again
  }

  /** User action: operators read how many readings of the current/latest burst are done. */
  public async getProgress(meterId: string): Promise<Progress | undefined> {
    try {
      return await this.client.invokeRPC(this.flow.describeProgress, MeterController.flowId(meterId));
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) return undefined;
      throw error;
    }
  }
}
