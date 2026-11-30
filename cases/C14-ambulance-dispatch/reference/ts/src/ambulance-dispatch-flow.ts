/** AmbulanceDispatchFlow: locate the address with three providers, then dispatch the first two of five crews. */

import {
  Attribute,
  ExecuteFailure,
  Join,
  StepList,
  StepMovement,
  Wait,
  deadEnd,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  withCancelingSiblingSteps,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import {
  GEOCODING_PROVIDERS,
  type CrewOffer,
  type FakeDispatchService,
  type FakeGeocodingService,
  type FakeRosteringService,
  type FakeStationDirectory,
  type GeocodingProvider,
  type Location,
} from "./dispatch-services.js";

export interface IncidentReport {
  readonly incidentNumber: string;
  readonly callerAddress: string;
}

export interface AddressLookup {
  readonly incidentNumber: string;
  readonly callerAddress: string;
  readonly provider: GeocodingProvider;
}

export interface LocatedIncident {
  readonly incidentNumber: string;
  readonly location: Location;
}

export interface CrewRequest {
  readonly incidentNumber: string;
  readonly stationId: string;
  readonly round: JoinRound;
}

export interface CrewSelection {
  readonly incidentNumber: string;
  readonly location: Location;
  readonly round: JoinRound;
}

export interface CrewDispatch {
  readonly incidentNumber: string;
  readonly location: Location;
  readonly crews: readonly CrewOffer[];
}

export interface DispatchedCrew extends CrewOffer {
  readonly dispatchReference: string;
}

export const STATIONS_ASKED = 5;
export const CREWS_DISPATCHED = 2;

export const incidentLocation = new Attribute("incident-location", jsonCodec<Location>({ typeName: "Location" }));
export const locationProvider = new Attribute("location-provider", stringCodec);
export const dispatchedCrews = new Attribute(
  "dispatched-crews",
  jsonCodec<DispatchedCrew[]>({ typeName: "DispatchedCrews" }),
);
// One round: five station branches and the join that takes the first two offers.
export const crewOffered = new Join("crew-offered", jsonCodec<CrewOffer>({ typeName: "CrewOffer" }));

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Ask the three geocoding providers for the caller's address at the same time."
class StartLocating implements Step<IncidentReport> {
  public getStepType(): string {
    return "StartLocating";
  }

  public execute(_context: Context, incident: IncidentReport): StepDecision {
    return goToMany(
      ...GEOCODING_PROVIDERS.map((provider) =>
        StepMovement.of(LocateAddress, {
          incidentNumber: incident.incidentNumber,
          callerAddress: incident.callerAddress,
          provider,
        }),
      ),
    );
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Locate the address with one provider; the first location found ends the other lookups."
class LocateAddress implements Step<AddressLookup> {
  public constructor(private readonly geocoding: FakeGeocodingService) {}

  public getStepType(): string {
    return "LocateAddress";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000,
      heartbeatTimeoutMs: 5 * 60_000,
      executeRetry: { initialIntervalMs: 2_000, maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordProviderFailure),
    };
  }

  public async execute(context: Context, lookup: AddressLookup): Promise<StepDecision> {
    const location = await this.geocoding.locateAddress(
      lookup.provider,
      lookup.callerAddress,
      context.cancellationSignal,
    );
    incidentLocation.set(context, location);
    locationProvider.set(context, lookup.provider);
    return withCancelingSiblingSteps(
      goTo(AskStations, { incidentNumber: lookup.incidentNumber, location }),
      LocateAddress,
    );
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Give up on a provider that keeps failing; the other lookups still count."
class RecordProviderFailure implements Step<AddressLookup> {
  public getStepType(): string {
    return "RecordProviderFailure";
  }

  public execute(_context: Context, lookup: AddressLookup): StepDecision {
    console.warn(`geocoding provider ${lookup.provider} gave up on incident ${lookup.incidentNumber}`);
    return deadEnd();
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask the five nearest stations for a crew and wait for the first two offers."
class AskStations implements Step<LocatedIncident> {
  public constructor(private readonly stations: FakeStationDirectory) {}

  public getStepType(): string {
    return "AskStations";
  }

  public execute(context: Context, incident: LocatedIncident): StepDecision {
    const stationIds = this.stations.nearestStations(incident.location, STATIONS_ASKED);
    return goToMany(
      ...crewOffered.fork(
        context,
        stationIds.map(
          (stationId) => (round: JoinRound) =>
            StepMovement.of(RequestCrew, { incidentNumber: incident.incidentNumber, stationId, round }),
        ),
        (round) =>
          StepMovement.of(AcceptFirstTwoCrews, {
            incidentNumber: incident.incidentNumber,
            location: incident.location,
            round,
          }),
      ),
    );
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask one station's rostering system for a crew and its arrival estimate."
class RequestCrew implements Step<CrewRequest> {
  public constructor(private readonly rostering: FakeRosteringService) {}

  public getStepType(): string {
    return "RequestCrew";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 10 * 60_000, heartbeatTimeoutMs: 10 * 60_000 };
  }

  public async execute(context: Context, request: CrewRequest): Promise<StepDecision> {
    const offer = await this.rostering.requestCrew(
      request.stationId,
      request.incidentNumber,
      context.cancellationSignal,
    );
    return crewOffered.endBranch(context, request.round, offer);
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Take the first two crew offers and withdraw the requests to the other stations."
class AcceptFirstTwoCrews implements Step<CrewSelection> {
  public getStepType(): string {
    return "AcceptFirstTwoCrews";
  }

  public waitFor(_context: Context, selection: CrewSelection): Wait {
    return Wait.until(crewOffered.forBranches(selection.round, CREWS_DISPATCHED));
  }

  public execute(context: Context, selection: CrewSelection): StepDecision {
    // A cancelling round is never reset: canceled stations never report.
    const crews = crewOffered.branchResults(context, selection.round);
    return withCancelingSiblingSteps(
      goTo(DispatchCrews, { incidentNumber: selection.incidentNumber, location: selection.location, crews }),
      RequestCrew,
    );
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both accepted crews with a stable reference per crew and record them."
class DispatchCrews implements Step<CrewDispatch> {
  public constructor(private readonly dispatch: FakeDispatchService) {}

  public getStepType(): string {
    return "DispatchCrews";
  }

  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000 };
  }

  public execute(context: Context, dispatch: CrewDispatch): StepDecision {
    const crews: DispatchedCrew[] = dispatch.crews.map((crew) => {
      const dispatchReference = `${context.flowId}-crew-${crew.stationId}`;
      this.dispatch.dispatchCrew(crew, dispatch.location, dispatchReference);
      return { ...crew, dispatchReference };
    });
    dispatchedCrews.set(context, crews);
    return gracefulComplete(crews);
  }
}

export class AmbulanceDispatchFlow implements Flow<IncidentReport> {
  private readonly startLocating = new StartLocating();
  private readonly locateAddress: LocateAddress;
  private readonly recordProviderFailure = new RecordProviderFailure();
  private readonly askStations: AskStations;
  private readonly requestCrew: RequestCrew;
  private readonly acceptFirstTwoCrews = new AcceptFirstTwoCrews();
  private readonly dispatchCrews: DispatchCrews;

  public constructor(
    geocoding: FakeGeocodingService,
    stations: FakeStationDirectory,
    rostering: FakeRosteringService,
    dispatch: FakeDispatchService,
  ) {
    this.locateAddress = new LocateAddress(geocoding);
    this.askStations = new AskStations(stations);
    this.requestCrew = new RequestCrew(rostering);
    this.dispatchCrews = new DispatchCrews(dispatch);
  }

  public getFlowType(): string {
    return "AmbulanceDispatchFlow";
  }

  public getSteps(): StepList<IncidentReport> {
    return StepList.startStep(this.startLocating).otherSteps(
      this.locateAddress,
      this.recordProviderFailure,
      this.askStations,
      this.requestCrew,
      this.acceptFirstTwoCrews,
      this.dispatchCrews,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [incidentLocation, locationProvider, dispatchedCrews],
      channels: [crewOffered],
    };
  }
}
