import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, IdReusePolicy,
  InitialAttribute, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { GradingFlow, gradingRecord, newGradingRecord } from "./grading-flow.js";
import { SessionFlow } from "./session-flow.js";
import type { GradingGateway, GradingReport, GradingRequest, ScoringService, SessionReporter } from "./types.js";

/** Wires Registry, Worker and Client once. Steps reach the Client through this holder. */
export async function startDexApplication(options: { serverAddress: string; blobCacheDirectory: string; scoring: ScoringService }) {
  let clientRef: Client | undefined;
  const client = (): Client => {
    if (!clientRef) throw new Error("client not ready");
    return clientRef;
  };
  let sessionFlow!: SessionFlow;

  const gateway: GradingGateway = {
    async startGrading(request: GradingRequest) {
      try {
        await client().startFlow(gradingFlow, request.gradingNumber, request, {
          requestId: `start-${request.gradingNumber}`,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
          attributes: [InitialAttribute.of(gradingRecord, newGradingRecord(request, "grading"))],
        });
      } catch (error: unknown) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
      }
    },
    async readFinishedGrading(gradingNumber: string): Promise<GradingReport | undefined> {
      const info = await client().describeFlow(gradingNumber);
      if (info.status === "running") return undefined;
      // A grading that closed without reporting counts by its stored result.
      const [record] = await client().getAttributes(gradingNumber, gradingRecord);
      return { gradingNumber, failed: record?.status !== "graded" };
    },
  };
  const reporter: SessionReporter = {
    async reportGrading(sessionFlowId, report) {
      try {
        await client().invokeRPC(sessionFlow.reportGrading, sessionFlowId, report);
      } catch (error: unknown) {
        // A session that is already closed (e.g. stopped by an operator) has nobody to tell.
        if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError || error instanceof FlowNotFoundError)) throw error;
      }
    },
  };
  const gradingFlow = new GradingFlow(options.scoring, reporter);
  sessionFlow = new SessionFlow(gateway);

  const registry = new Registry([sessionFlow, gradingFlow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  clientRef = new Client(registry, blobCache, { serverAddress: options.serverAddress });
  const connected = clientRef;
  return {
    client: connected,
    sessionFlow,
    gradingFlow,
    async stop(): Promise<void> {
      await worker.close();
      await connected.close();
      blobCache.close();
    },
  };
}
export type DexApplication = Awaited<ReturnType<typeof startDexApplication>>;
