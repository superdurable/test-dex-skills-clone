import { Client, IdReusePolicy, Registry, Worker, openBlobCache, type BlobCache } from "@superdurable/dex";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EmergencyDispatchFlow,
  incidentAttributes,
  outcomeCodec,
  type IncidentInput,
} from "./emergency-dispatch-flow.js";
import type { ExternalServices } from "./services.js";
import type { IncidentOutcome, IncidentView } from "./types.js";

const flowIdFor = (incidentNumber: string): string => `incident-${incidentNumber}`;

/**
 * Minimal controller: starts the process, offers the one user action
 * (report an incident), and reads state for dispatchers.
 */
export class DispatchController {
  private constructor(
    private readonly flow: EmergencyDispatchFlow,
    private readonly client: Client,
    private readonly stopAll: () => Promise<void>,
  ) {}

  public static async start(serverAddress: string, services: ExternalServices): Promise<DispatchController> {
    const flow = new EmergencyDispatchFlow(services);
    const registry = new Registry([flow]);
    const directory = await mkdtemp(join(tmpdir(), "dispatch-blobs-"));
    const blobCache: BlobCache = openBlobCache({ directory, maxBytes: 64 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      await rm(directory, { recursive: true, force: true });
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    const stopAll = async (): Promise<void> => {
      await worker.close();
      await client.close();
      blobCache.close();
      await rm(directory, { recursive: true, force: true });
    };
    return new DispatchController(flow, client, stopAll);
  }

  /**
   * User action: report an incident. The incident number is the Flow identity,
   * so reporting it twice (retry, double click) attaches to the same run and
   * never dispatches twice.
   */
  public async reportIncident(incident: IncidentInput): Promise<void> {
    await this.client.startFlow(this.flow, flowIdFor(incident.incidentNumber), incident, {
      requestId: `report-incident-${incident.incidentNumber}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
    });
  }

  /** State for dispatchers: location used, which provider found it, crews dispatched. */
  public async getIncident(incidentNumber: string): Promise<IncidentView> {
    const [status, location, provider, crews] = await this.client.getAttributes(
      flowIdFor(incidentNumber),
      incidentAttributes.incidentStatus,
      incidentAttributes.locationUsed,
      incidentAttributes.locationProvider,
      incidentAttributes.dispatchedCrews,
    );
    return {
      status: status ?? "starting",
      location,
      locationProvider: provider as IncidentView["locationProvider"],
      dispatchedCrews: crews ?? [],
    };
  }

  /** Waits for the incident to close; returns its result or throws when it failed. */
  public async waitForOutcome(incidentNumber: string, timeoutMs: number): Promise<IncidentOutcome> {
    const result = await this.client.waitForFlow(flowIdFor(incidentNumber), timeoutMs);
    if (result.status !== "completed") {
      throw new Error(`incident ${incidentNumber} ended ${result.status}`);
    }
    return result.singleOutput(outcomeCodec);
  }

  public stop(): Promise<void> {
    return this.stopAll();
  }
}
