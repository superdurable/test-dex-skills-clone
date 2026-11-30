import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, LongPollTimeoutError, IdReusePolicy,
} from "@superdurable/dex";
import { DigitizationFlow, digitizationAttributes as a, type DigitizationState, type KindState } from "./digitization-flow.js";

const flowIdFor = (collectionId: string): string => `digitization-${collectionId}`;

/** Minimal controller: start, stop, read state. No UI, no HTTP. */
export class DigitizationController {
  public constructor(private readonly client: Client, private readonly flow: DigitizationFlow) {}

  /** Starts both kinds of work. Repeating the call for the same collection attaches to the same run. */
  public async startDigitization(collectionId: string, customerId: string, boxCount: number): Promise<"started" | "already-digitized"> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(collectionId), { collectionId, customerId, boxCount }, {
        requestId: `start-digitization-${collectionId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return "already-digitized"; // a different request owns this collection
      }
      throw error;
    }
  }

  /** Archivist stops the digitization, e.g. when a monthly quota runs out. */
  public async stopDigitization(collectionId: string): Promise<"stop-requested" | "already-finished" | "unknown-collection"> {
    try {
      await this.client.invokeRPC(this.flow.stopDigitization, flowIdFor(collectionId));
      return "stop-requested";
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return "unknown-collection";
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        try {
          await this.client.describeFlow(flowIdFor(collectionId));
          return "already-finished";
        } catch (describeError: unknown) {
          if (describeError instanceof FlowNotFoundError) {
            return "unknown-collection";
          }
          throw describeError;
        }
      }
      throw error;
    }
  }

  /** Per kind: boxes done and whether it stopped early. Works for running and finished runs. */
  public async getDigitizationState(collectionId: string): Promise<DigitizationState | undefined> {
    try {
      const [boxCount, stop, ocrDone, ocrStatus, colorDone, colorStatus] = await this.client.getAttributes(
        flowIdFor(collectionId), a.boxCount, a.stopRequested, a.ocrBoxesDone, a.ocrStatus, a.colorBoxesDone, a.colorStatus,
      );
      const kind = (done: number | undefined, status: string | undefined): KindState => ({
        boxesDone: done ?? 0,
        status: status ?? "running",
        stoppedEarly: status === "stopped",
      });
      return {
        boxCount: boxCount ?? 0,
        stopRequested: stop ?? false,
        ocr: kind(ocrDone, ocrStatus),
        colorCorrection: kind(colorDone, colorStatus),
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  /** The digitization has ended once both kinds finished or stopped. */
  public async waitUntilDigitizationEnded(collectionId: string, timeoutMs: number): Promise<"ended" | "still-running"> {
    try {
      await this.client.waitForFlow(flowIdFor(collectionId), timeoutMs);
      return "ended";
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) {
        return "still-running";
      }
      throw error;
    }
  }
}
