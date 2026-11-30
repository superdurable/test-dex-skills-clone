/** A minimal controller: start one dispatch per incident and read what dispatchers see. */

import { Client, FlowAlreadyStartedError, Registry, openBlobCache } from "@superdurable/dex";

import {
  AmbulanceDispatchFlow,
  dispatchedCrews,
  incidentLocation,
  locationProvider,
  type DispatchedCrew,
  type IncidentReport,
} from "./ambulance-dispatch-flow.js";
import {
  FakeDispatchService,
  FakeGeocodingService,
  FakeRosteringService,
  FakeStationDirectory,
  type Location,
} from "./dispatch-services.js";

export interface IncidentDispatchView {
  readonly location?: Location;
  readonly locationProvider?: string;
  readonly dispatchedCrews: readonly DispatchedCrew[];
}

export function incidentFlowId(incidentNumber: string): string {
  return `incident-${incidentNumber}`;
}

export class AmbulanceDispatchController {
  public constructor(
    private readonly client: Client,
    private readonly flow: AmbulanceDispatchFlow,
  ) {}

  /** Starts one dispatch per incident; reporting the same incident again starts nothing new. */
  public async reportIncident(incident: IncidentReport): Promise<string> {
    const flowId = incidentFlowId(incident.incidentNumber);
    try {
      await this.client.startFlow(this.flow, flowId, incident);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Reads the location used, the provider that found it, and the dispatched crews. */
  public async readDispatch(incidentNumber: string): Promise<IncidentDispatchView> {
    const [location, provider, crews] = await this.client.getAttributes(
      incidentFlowId(incidentNumber),
      incidentLocation,
      locationProvider,
      dispatchedCrews,
    );
    return { location, locationProvider: provider, dispatchedCrews: crews ?? [] };
  }
}

export function newAmbulanceDispatchController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): AmbulanceDispatchController {
  const flow = new AmbulanceDispatchFlow(
    new FakeGeocodingService(),
    new FakeStationDirectory(),
    new FakeRosteringService(),
    new FakeDispatchService(),
  );
  const cache = openBlobCache({ directory: ".dex-blob-cache/ambulance-dispatch", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new AmbulanceDispatchController(client, flow);
}
