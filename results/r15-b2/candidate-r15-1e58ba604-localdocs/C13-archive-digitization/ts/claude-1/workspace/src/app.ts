import { Client, Registry, Worker, openBlobCache, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowClosingError } from "@superdurable/dex";
import { DigitizationFlow, colorStatus, ocrStatus, stopRequested, type LaneStatus } from "./flow.js";

export async function startApplication(serverAddress: string, blobDir: string) {
  const flow = new DigitizationFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobDir, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) { await worker.close(); blobCache.close(); throw e; }
  const client = new Client(registry, blobCache, { serverAddress });

  return {
    async start(collectionId: string, boxCount: number): Promise<void> {
      // Flow ID = collection; fixed request ID makes retries of the same start idempotent.
      await client.startFlow(flow, collectionId, { collectionId, boxCount }, {
        requestId: `digitize:${collectionId}`, ignoreAlreadyStarted: true,
      }).catch((e) => { if (!(e instanceof FlowAlreadyStartedError)) throw e; });
    },
    /** Returns false when the digitization already ended (nothing to stop). */
    async stop(collectionId: string): Promise<boolean> {
      try { await client.invokeRPC(flow.stopDigitization, collectionId); return true; }
      catch (e) {
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) return false;
        throw e;
      }
    },
    async status(collectionId: string) {
      const info = await client.describeFlow(collectionId);
      const [ocr, color, stop] = await client.getAttributes(collectionId, ocrStatus, colorStatus, stopRequested);
      return { flowStatus: info.status, ocr: ocr as LaneStatus | undefined, colorCorrection: color as LaneStatus | undefined, stopRequested: stop === true };
    },
    async stopApp(): Promise<void> { await worker.close(); await client.close(); blobCache.close(); },
  };
}
