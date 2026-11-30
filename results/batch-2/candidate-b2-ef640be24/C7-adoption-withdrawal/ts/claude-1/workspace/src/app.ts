import {
  Client, FlowNotActiveOrNotFoundError, FlowNotFoundError, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import { AdoptionApplicationFlow, type HomeVisits } from "./adoption-application-flow.js";
import { HomeVisitFlow, visitOutcome } from "./home-visit-flow.js";
import { AdoptionController } from "./controller.js";
import { fakeVisitService, type VisitService } from "./services.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Reaches the separate HomeVisitFlow through the Client, which exists only after bootstrap. */
class ClientHomeVisits implements HomeVisits {
  public client?: Client;
  public constructor(private readonly homeVisitFlow: HomeVisitFlow) {}

  private requireClient(): Client {
    if (this.client === undefined) throw new Error("Dex client is not ready");
    return this.client;
  }

  public async startHomeVisit(visitNumber: string, applicationNumber: string): Promise<void> {
    await this.requireClient().startFlow(this.homeVisitFlow, visitNumber, { visitNumber, applicationNumber }, {
      requestId: `start-${visitNumber}`,
      ignoreAlreadyStarted: true,
    });
  }

  public async waitForHomeVisitResult(visitNumber: string, timeoutMs: number): Promise<"pass" | "fail" | "pending"> {
    const client = this.requireClient();
    try {
      const result = await client.waitForFlow(visitNumber, timeoutMs);
      if (result.status !== "completed") return "fail"; // stopped or failed by the visit team
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return "fail";
      // LongPollTimeoutError and the like: the visit is still open.
      return "pending";
    }
    const [outcome] = await client.getAttributes(visitNumber, visitOutcome);
    return outcome === "pass" ? "pass" : "fail";
  }

  public async stopHomeVisit(visitNumber: string, reason: string): Promise<boolean> {
    try {
      await this.requireClient().stopFlow(visitNumber, { reason });
      return true;
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) return false;
      throw error;
    }
  }
}

export interface AdoptionApp {
  readonly controller: AdoptionController;
  stop(): Promise<void>;
}

/** Starts the Worker and Client and returns the controller. */
export async function startAdoptionApp(
  serverAddress: string,
  visitService: VisitService = fakeVisitService,
): Promise<AdoptionApp> {
  const homeVisitFlow = new HomeVisitFlow(visitService);
  const visits = new ClientHomeVisits(homeVisitFlow);
  const applicationFlow = new AdoptionApplicationFlow(visits);
  const registry = new Registry([applicationFlow, homeVisitFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "adoption-cache-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  visits.client = client;
  return {
    controller: new AdoptionController(client, applicationFlow, homeVisitFlow),
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
      await rm(cacheDirectory, { recursive: true, force: true });
    },
  };
}
