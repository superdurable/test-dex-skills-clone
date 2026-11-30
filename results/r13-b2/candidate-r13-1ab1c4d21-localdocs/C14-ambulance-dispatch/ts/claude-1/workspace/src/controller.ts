import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, IdReusePolicy, Registry, Worker, openBlobCache, type BlobCache } from "@superdurable/dex";
import {
  IncidentDispatchFlow, dispatchedAttr, failedProvidersAttr, locationAttr, offersAttr, providerAttr, statusAttr,
  type CrewOffer, type DispatchedCrew, type Location,
} from "./flow.js";

export interface IncidentView {
  incidentNumber: string;
  flowStatus: string;
  status?: string;
  location?: Location;
  locationProvider?: string;
  failedProviders: string[];
  crewOffers: CrewOffer[];
  dispatchedCrews: DispatchedCrew[];
}

/** Starts the process (Worker + Client), reports incidents, and reads their state. */
export class IncidentController {
  private constructor(
    private readonly flow: IncidentDispatchFlow, private readonly client: Client,
    private readonly worker: Worker, private readonly cache: BlobCache,
  ) {}

  static async start(serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801"): Promise<IncidentController> {
    const flow = new IncidentDispatchFlow();
    const registry = new Registry([flow]);
    const cache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "incident-blob-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, cache, { serverAddress });
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    return new IncidentController(flow, new Client(registry, cache, { serverAddress }), worker, cache);
  }

  private flowId(n: string) { return `incident-${n}`; }

  /** User action: a call taker reports an incident. Repeating the call is safe. */
  async reportIncident(incidentNumber: string, address: string): Promise<void> {
    await this.client.startFlow(this.flow, this.flowId(incidentNumber), { incidentNumber, address }, {
      requestId: `start-${this.flowId(incidentNumber)}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
  }

  /** What dispatchers see: location, provider, dispatched crews. */
  async getIncident(incidentNumber: string): Promise<IncidentView> {
    const id = this.flowId(incidentNumber);
    const info = await this.client.describeFlow(id);
    const [status, location, provider, failed, offers, dispatched] = await this.client.getAttributes(
      id, statusAttr, locationAttr, providerAttr, failedProvidersAttr, offersAttr, dispatchedAttr);
    return {
      incidentNumber, flowStatus: info.status, status, location, locationProvider: provider,
      failedProviders: failed ?? [], crewOffers: offers ?? [], dispatchedCrews: dispatched ?? [],
    };
  }

  async stop(): Promise<void> {
    await this.worker.close();
    await this.client.close();
    this.cache.close();
  }
}
