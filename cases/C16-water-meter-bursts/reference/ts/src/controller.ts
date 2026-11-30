/** A minimal controller: accept readings from the meter gateway and read a meter's progress. */

import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  Registry,
  openBlobCache,
} from "@superdurable/dex";

import { MeterReadingFlow, readingsDone, type MeterReading } from "./meter-reading-flow.js";
import { FakeConsumptionService, FakeLeakDetectionService } from "./meter-services.js";

// A start can lose a race with another start or with the run completing; then publish again.
const MAXIMUM_ACCEPT_ATTEMPTS = 3;

export class MeterReadingController {
  public constructor(
    private readonly client: Client,
    private readonly flow: MeterReadingFlow,
  ) {}

  /** Publishes the reading to the meter's run, or starts a new run with it. */
  public async acceptReading(reading: MeterReading): Promise<void> {
    const flowId = meterFlowId(reading.meterId);
    for (let attempt = 1; attempt <= MAXIMUM_ACCEPT_ATTEMPTS; attempt++) {
      try {
        await this.client.invokeRPC(this.flow.submitMeterReading, flowId, reading);
        return;
      } catch (error) {
        if (!isFlowNotRunning(error)) {
          throw error;
        }
      }
      try {
        await this.client.startFlow(this.flow, flowId, { startReading: reading }, {
          // A quiet meter's run has completed; its next reading starts a new run with the same ID.
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          requestId: `meter-reading-${reading.meterId}-${reading.sequence}`,
          // A resend of the reading that started the latest run is already accepted.
          ignoreAlreadyStarted: true,
        });
        return;
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError)) {
          throw error;
        }
      }
    }
    throw new Error(`could not accept reading ${reading.sequence} of meter ${reading.meterId}`);
  }

  /** Reads how many readings the meter's current or latest run has handled. */
  public async readReadingsDone(meterId: string): Promise<number> {
    const [done] = await this.client.getAttributes(meterFlowId(meterId), readingsDone);
    return done ?? 0;
  }
}

function isFlowNotRunning(error: unknown): boolean {
  return error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError;
}

export function meterFlowId(meterId: string): string {
  return `meter-${meterId}`;
}

export function newMeterReadingController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): MeterReadingController {
  const flow = new MeterReadingFlow(new FakeConsumptionService(), new FakeLeakDetectionService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/meter-readings", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new MeterReadingController(client, flow);
}
