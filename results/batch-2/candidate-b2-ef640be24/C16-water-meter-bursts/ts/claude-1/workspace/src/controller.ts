import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  IdReusePolicy,
  type Client,
} from "@superdurable/dex";
import type { MeterFlow, MeterProgress, MeterReading } from "./meter-flow.ts";
import { startMeterProcess } from "./process.ts";
import { fixedConsumptionService, fixedLeakService, type ConsumptionService } from "./services.ts";

const meterFlowId = (meterId: string): string => `meter-${meterId}`;
const MAX_ADMISSION_ATTEMPTS = 8;

/** The meter controller: every user action and the state read go through here. */
export class MeterController {
  public constructor(
    private readonly client: Client,
    private readonly meterFlow: MeterFlow,
  ) {}

  /**
   * Accepts one reading from the gateway. Safe to call again for the same reading.
   * Publishes to the meter's open run; when there is none, starts one with the reading as input.
   */
  public async submitReading(reading: MeterReading): Promise<void> {
    const flowId = meterFlowId(reading.meterId);
    for (let attempt = 1; attempt <= MAX_ADMISSION_ATTEMPTS; attempt++) {
      try {
        await this.client.invokeRPC(this.meterFlow.acceptReading, flowId, reading);
        return;
      } catch (error: unknown) {
        // Closing rejects the publish; so does no open run. Either way a new run may be needed.
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
          throw error;
        }
        if (error instanceof FlowClosingError) {
          await sleep(25 * attempt);
        }
      }
      try {
        await this.client.startFlow(this.meterFlow, flowId, { reading }, {
          idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
          // A redelivery of the reading that started the latest run attaches to it instead of rerunning.
          requestId: `reading-${reading.meterId}-${reading.sequence}`,
          ignoreAlreadyStarted: true,
        });
        return;
      } catch (error: unknown) {
        // Another reading started the run first (or the old run is still closing): publish to it.
        if (!(error instanceof FlowAlreadyStartedError) && !(error instanceof FlowClosingError)) {
          throw error;
        }
      }
    }
    throw new Error(`reading ${reading.meterId}:${reading.sequence} was not admitted`);
  }

  /** Operator action: handle the blocked reading again. */
  public async retryBlockedReading(meterId: string): Promise<void> {
    await this.client.invokeRPC(this.meterFlow.retryBlockedReading, meterFlowId(meterId));
  }

  /** Operator action: drop the blocked reading and continue with the next one. */
  public async skipBlockedReading(meterId: string): Promise<void> {
    await this.client.invokeRPC(this.meterFlow.skipBlockedReading, meterFlowId(meterId));
  }

  /** Progress of the meter's open run. `undefined` when the meter has nothing running. */
  public async getMeterProgress(meterId: string): Promise<MeterProgress | undefined> {
    try {
      return await this.client.invokeRPC(this.meterFlow.getMeterProgress, meterFlowId(meterId));
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Whether the meter's last run has closed, so nothing is running for it. */
  public async isQuiet(meterId: string): Promise<boolean> {
    return (await this.client.describeFlow(meterFlowId(meterId))).status !== "running";
  }
}

// Demo: `npm start` against a running `dexcli dev` (DEX_FLOW_SERVICE_ADDRESS, default 127.0.0.1:8801).
async function demo(): Promise<void> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const run = Date.now().toString(36); // demo-only: keeps repeated demo runs on fresh meters
  const stuckMeter = `stuck-${run}`;
  let failStuckMeter = true;
  const calls: string[] = [];
  const consumption: ConsumptionService = {
    async addConsumption(reference, volume, signal) {
      calls.push(reference);
      if (failStuckMeter && reference.startsWith(stuckMeter)) {
        throw new Error("consumption service unavailable");
      }
      return fixedConsumptionService.addConsumption(reference, volume, signal);
    },
  };
  const directory = await mkdtemp(join(tmpdir(), "meter-blobs-"));
  const meterProcess = await startMeterProcess({
    serverAddress,
    blobCacheDirectory: directory,
    consumption,
    leaks: fixedLeakService,
  });
  const controller = new MeterController(meterProcess.client, meterProcess.meterFlow);
  const burst = (meterId: string, count: number): MeterReading[] =>
    Array.from({ length: count }, (_, i) => ({ meterId, sequence: i + 1, volume: 1.5 }));
  try {
    // 1. A burst of 50 for one meter, all at once, plus a redelivery of reading 7.
    const burstMeter = `burst-${run}`;
    await Promise.all([...burst(burstMeter, 50), ...burst(burstMeter, 7).slice(6)].map((r) => controller.submitReading(r)));
    console.log("progress after submit:", await controller.getMeterProgress(burstMeter));
    await waitUntil(() => controller.isQuiet(burstMeter));
    console.log(`${burstMeter} quiet; consumption calls:`, calls.filter((c) => c.startsWith(burstMeter)).length);

    // 2. A reading after the meter went quiet starts a new run.
    await controller.submitReading({ meterId: burstMeter, sequence: 51, volume: 2 });
    await waitUntil(() => controller.isQuiet(burstMeter));

    // 3. A blocked reading: the service fails, the queue holds, an operator retries.
    await Promise.all(burst(stuckMeter, 3).map((r) => controller.submitReading(r)));
    await waitUntil(async () => (await controller.getMeterProgress(stuckMeter))?.status === "blocked", 120_000);
    console.log("blocked:", await controller.getMeterProgress(stuckMeter));
    failStuckMeter = false;
    await controller.retryBlockedReading(stuckMeter);
    await waitUntil(() => controller.isQuiet(stuckMeter));
    console.log(`${stuckMeter} quiet after retry`);
  } finally {
    await meterProcess.stop();
    await rm(directory, { recursive: true, force: true });
  }
}

async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting");
    }
    await sleep(200);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await demo();
}
