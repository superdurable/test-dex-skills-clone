import {
  Client, FlowAlreadyStartedError, IdReusePolicy, Registry, Worker, openBlobCache,
  type BlobCache,
} from "@superdurable/dex";
import {
  AmbulanceDispatchFlow, alerts, dispatchedCrews, incidentStatus, locationProvider, usedLocation, withdrawnStations,
  type DispatchedCrew,
} from "./ambulance-dispatch-flow.js";
import type { DispatchServices, GeoLocation } from "./services.js";

export interface IncidentView {
  readonly incidentNumber: string;
  readonly status: string;
  readonly location?: GeoLocation;
  readonly locationProvider?: string;
  readonly dispatchedCrews: readonly DispatchedCrew[];
  readonly withdrawnStations: readonly string[];
  readonly alerts: readonly string[];
}

const flowIdOf = (incidentNumber: string): string => `incident-${incidentNumber}`;

/** Minimal controller: starts the process, triggers the user action (reporting an incident), reads its state. */
export class DispatchController {
  private constructor(
    private readonly flow: AmbulanceDispatchFlow,
    private readonly client: Client,
    private readonly worker: Worker,
    private readonly blobCache: BlobCache,
  ) {}

  public static async start(services: DispatchServices, serverAddress: string, blobCacheDirectory: string): Promise<DispatchController> {
    const flow = new AmbulanceDispatchFlow(services);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 64 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    return new DispatchController(flow, new Client(registry, blobCache, { serverAddress }), worker, blobCache);
  }

  /** User action: report an incident. Repeating the same incident number attaches to the same run. */
  public async reportIncident(incidentNumber: string, address: string): Promise<{ flowId: string }> {
    const flowId = flowIdOf(incidentNumber);
    try {
      await this.client.startFlow(this.flow, flowId, { incidentNumber, address }, {
        requestId: `report-${incidentNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Same flow id with another request: the incident number is already in use.
      throw new Error(`incident ${incidentNumber} was already reported`, { cause: error });
    }
    return { flowId };
  }

  /** What dispatchers see: the location used, its provider, and the crews dispatched. */
  public async getIncident(incidentNumber: string): Promise<IncidentView> {
    const [status, location, provider, crews, withdrawn, alertList] = await this.client.getAttributes(
      flowIdOf(incidentNumber), incidentStatus, usedLocation, locationProvider, dispatchedCrews, withdrawnStations, alerts,
    );
    return {
      incidentNumber,
      status: status ?? "starting",
      location,
      locationProvider: provider,
      dispatchedCrews: crews ?? [],
      withdrawnStations: withdrawn ?? [],
      alerts: alertList ?? [],
    };
  }

  /** Waits for the process to close, bounded; returns the final view. */
  public async waitForIncident(incidentNumber: string, timeoutMs: number): Promise<IncidentView> {
    await this.client.waitForFlow(flowIdOf(incidentNumber), timeoutMs);
    return this.getIncident(incidentNumber);
  }

  public async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.blobCache.close();
  }
}
