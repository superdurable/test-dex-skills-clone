import {
  Attribute,
  ExecuteFailure,
  IndexType,
  Join,
  StepList,
  StepMovement,
  Wait,
  declareRPCMethod,
  deadEnd,
  forceFail,
  gracefulComplete,
  goTo,
  goToMany,
  jsonCodec,
  joinRoundCodec,
  stringCodec,
  withCancelingSiblingSteps,
  type AsyncContext,
  type Context,
  type Flow,
  type JoinRound,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { ExternalServices } from "./services.js";
import type {
  Crew,
  DispatchOrder,
  GeocodeRequest,
  GeocodingProvider,
  IncidentOutcome,
  Location,
  LocatedIncident,
  Station,
  StationAnswer,
} from "./types.js";

export interface IncidentInput {
  readonly incidentNumber: string;
  /** Caller's address, free text. */
  readonly address: string;
}

const NEAREST_STATION_COUNT = 5;
const CREWS_NEEDED = 2;

const incidentCodec = jsonCodec<IncidentInput>();
const geocodeRequestCodec = jsonCodec<GeocodeRequest>();
const locatedIncidentCodec = jsonCodec<LocatedIncident>();
const dispatchOrderCodec = jsonCodec<DispatchOrder>();
const locationCodec = jsonCodec<Location>();
const crewListCodec = jsonCodec<readonly Crew[]>();
const providerListCodec = jsonCodec<readonly string[]>();
const stationListCodec = jsonCodec<readonly Station[]>();
const outcomeCodec = jsonCodec<IncidentOutcome>();

// --- durable state ---------------------------------------------------------
// dex:indexed-attribute attribute-key:incident-status index-key:keyword1 index-type:keyword value-type:string description:"Incident status"
const incidentStatus = new Attribute("incident-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
const incidentAddress = new Attribute("incident-address", stringCodec);
const locationUsed = new Attribute("location-used", locationCodec);
const locationProvider = new Attribute("location-provider", stringCodec);
const failedGeocodingProviders = new Attribute("failed-geocoding-providers", providerListCodec);
const nearestStations = new Attribute("nearest-stations", stationListCodec);
const dispatchedCrews = new Attribute("dispatched-crews", crewListCodec);

/** Station answers; each branch reports exactly once per round. */
const stationAnswers = new Join("station-answers", jsonCodec<StationAnswer>());

interface CrewRequest {
  readonly incidentNumber: string;
  readonly station: Station;
  readonly round: JoinRound;
}
const crewRequestCodec = jsonCodec<CrewRequest>();

interface StationAnswerSelection {
  readonly incidentNumber: string;
  readonly round: JoinRound;
}
const answerSelectionCodec = jsonCodec<StationAnswerSelection>();

// --- geocoding -------------------------------------------------------------
// Providers answer within seconds to minutes and bill per open minute, so the
// call is aborted through the cancellation signal when another provider wins.
const geocodeOptions: StepOptions = {
  executeMethodTimeoutMs: 10 * 60_000,
  heartbeatTimeoutMs: 11 * 60_000,
  executeRetry: { maximumAttempts: 3, initialIntervalMs: 5_000, totalDurationMs: 35 * 60_000 },
};

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Record the incident and ask all three geocoding providers for the caller's location."
class StartGeocoding implements Step<IncidentInput> {
  public readonly inputCodec = incidentCodec;
  public getStepType(): string {
    return "StartGeocoding";
  }
  public execute(context: Context, incident: IncidentInput): StepDecision {
    incidentStatus.set(context, "locating");
    incidentAddress.set(context, incident.address);
    return goToMany(
      StepMovement.of(GeocodeWithProviderAlpha, { ...incident, provider: "geo-alpha" as const }),
      StepMovement.of(GeocodeWithProviderBravo, { ...incident, provider: "geo-bravo" as const }),
      StepMovement.of(GeocodeWithProviderCharlie, { ...incident, provider: "geo-charlie" as const }),
    );
  }
}

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Geocode the address with provider alpha; the first provider to answer cancels the others."
class GeocodeWithProviderAlpha implements Step<GeocodeRequest> {
  public readonly inputCodec = geocodeRequestCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "GeocodeWithProviderAlpha";
  }
  public getStepOptions(): StepOptions {
    return { ...geocodeOptions, executeFailure: ExecuteFailure.proceedTo(GiveUpGeocodingProvider) };
  }
  public async execute(context: AsyncContext, request: GeocodeRequest): Promise<StepDecision> {
    const location = await this.services.geocode("geo-alpha", request.address, context.cancellationSignal);
    return withCancelingSiblingSteps(
      goTo(RecordGeocodedLocation, { ...request, provider: "geo-alpha" as const, location }),
      GeocodeWithProviderBravo,
      GeocodeWithProviderCharlie,
    );
  }
}

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Geocode the address with provider bravo; the first provider to answer cancels the others."
class GeocodeWithProviderBravo implements Step<GeocodeRequest> {
  public readonly inputCodec = geocodeRequestCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "GeocodeWithProviderBravo";
  }
  public getStepOptions(): StepOptions {
    return { ...geocodeOptions, executeFailure: ExecuteFailure.proceedTo(GiveUpGeocodingProvider) };
  }
  public async execute(context: AsyncContext, request: GeocodeRequest): Promise<StepDecision> {
    const location = await this.services.geocode("geo-bravo", request.address, context.cancellationSignal);
    return withCancelingSiblingSteps(
      goTo(RecordGeocodedLocation, { ...request, provider: "geo-bravo" as const, location }),
      GeocodeWithProviderAlpha,
      GeocodeWithProviderCharlie,
    );
  }
}

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Geocode the address with provider charlie; the first provider to answer cancels the others."
class GeocodeWithProviderCharlie implements Step<GeocodeRequest> {
  public readonly inputCodec = geocodeRequestCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "GeocodeWithProviderCharlie";
  }
  public getStepOptions(): StepOptions {
    return { ...geocodeOptions, executeFailure: ExecuteFailure.proceedTo(GiveUpGeocodingProvider) };
  }
  public async execute(context: AsyncContext, request: GeocodeRequest): Promise<StepDecision> {
    const location = await this.services.geocode("geo-charlie", request.address, context.cancellationSignal);
    return withCancelingSiblingSteps(
      goTo(RecordGeocodedLocation, { ...request, provider: "geo-charlie" as const, location }),
      GeocodeWithProviderAlpha,
      GeocodeWithProviderBravo,
    );
  }
}

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Keep the first location found; a result that arrives at the same moment is dropped."
class RecordGeocodedLocation implements Step<LocatedIncident> {
  public readonly inputCodec = locatedIncidentCodec;
  public getStepType(): string {
    return "RecordGeocodedLocation";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [locationProvider.lock()] };
  }
  public execute(context: Context, located: LocatedIncident): StepDecision {
    if (locationProvider.get(context) !== undefined) {
      return deadEnd();
    }
    locationProvider.set(context, located.provider);
    locationUsed.set(context, located.location);
    incidentStatus.set(context, "located");
    return goTo(FindNearestStations, located);
  }
}

// dex:group group-id:locate group-label:"Locate caller"
// dex:explanation text:"Give up on a geocoding provider that keeps failing; fail the incident only when all three have failed."
class GiveUpGeocodingProvider implements Step<GeocodeRequest> {
  public readonly inputCodec = geocodeRequestCodec;
  public getStepType(): string {
    return "GiveUpGeocodingProvider";
  }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [failedGeocodingProviders.lock()] };
  }
  public execute(context: Context, request: GeocodeRequest): StepDecision {
    const failed = [...(failedGeocodingProviders.get(context) ?? [])];
    if (!failed.includes(request.provider)) {
      failed.push(request.provider);
    }
    failedGeocodingProviders.set(context, failed);
    if (failed.length < 3) {
      return deadEnd();
    }
    incidentStatus.set(context, "location-failed");
    return forceFail("all geocoding providers failed");
  }
}

// --- crews -----------------------------------------------------------------
// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Find the five nearest stations and ask each one for a crew."
class FindNearestStations implements Step<LocatedIncident> {
  public readonly inputCodec = locatedIncidentCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "FindNearestStations";
  }
  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5, initialIntervalMs: 2_000 } };
  }
  public async execute(context: AsyncContext, located: LocatedIncident): Promise<StepDecision> {
    const stations = await this.services.findNearestStations(located.location, NEAREST_STATION_COUNT);
    if (stations.length === 0) {
      incidentStatus.set(context, "no-station-found");
      return forceFail("no ambulance station found near the location");
    }
    nearestStations.set(context, stations);
    incidentStatus.set(context, "awaiting-crews");
    return goToMany(
      ...stationAnswers.fork(
        context,
        stations.map(
          (station) => (round: JoinRound) =>
            StepMovement.of(RequestStationCrew, { incidentNumber: located.incidentNumber, station, round }),
        ),
        (round) => StepMovement.of(SelectFirstTwoCrews, { incidentNumber: located.incidentNumber, round }),
      ),
    );
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask one station's rostering system for a crew; the request is withdrawn if this step is canceled."
class RequestStationCrew implements Step<CrewRequest> {
  public readonly inputCodec = crewRequestCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "RequestStationCrew";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10 * 60_000,
      heartbeatTimeoutMs: 11 * 60_000,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 5_000, totalDurationMs: 35 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(ReportStationUnreachable),
    };
  }
  public async execute(context: AsyncContext, request: CrewRequest): Promise<StepDecision> {
    const crew = await this.services.requestCrew(
      request.station.stationId,
      request.incidentNumber,
      context.cancellationSignal,
    );
    return stationAnswers.endBranch(context, request.round, { stationId: request.station.stationId, crew });
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Report a station that could not be reached as an answer without a crew."
class ReportStationUnreachable implements Step<CrewRequest> {
  public readonly inputCodec = crewRequestCodec;
  public getStepType(): string {
    return "ReportStationUnreachable";
  }
  public execute(context: Context, request: CrewRequest): StepDecision {
    return stationAnswers.endBranch(context, request.round, { stationId: request.station.stationId });
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Take the first two station answers, withdraw the other requests and ignore later answers."
class SelectFirstTwoCrews implements Step<StationAnswerSelection> {
  public readonly inputCodec = answerSelectionCodec;
  public getStepType(): string {
    return "SelectFirstTwoCrews";
  }
  public waitFor(_context: Context, selection: StationAnswerSelection): Wait {
    return Wait.until(stationAnswers.forBranches(selection.round, Math.min(CREWS_NEEDED, selection.round.branchCount)));
  }
  public execute(context: Context, selection: StationAnswerSelection): StepDecision {
    const crews = stationAnswers
      .branchResults(context, selection.round)
      .flatMap((answer) => (answer.crew === undefined ? [] : [answer.crew]));
    if (crews.length === 0) {
      incidentStatus.set(context, "no-crew-available");
      return withCancelingSiblingSteps(forceFail("no station could provide a crew"), RequestStationCrew);
    }
    return withCancelingSiblingSteps(
      goTo(DispatchCrews, { incidentNumber: selection.incidentNumber, crews }),
      RequestStationCrew,
    );
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both crews once each, using one stable reference per crew so repeats are dropped."
class DispatchCrews implements Step<DispatchOrder> {
  public readonly inputCodec = dispatchOrderCodec;
  public constructor(private readonly services: ExternalServices) {}
  public getStepType(): string {
    return "DispatchCrews";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 10, initialIntervalMs: 1_000, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordDispatchFailure),
    };
  }
  public async execute(context: Context, order: DispatchOrder): Promise<StepDecision> {
    // The reference is fixed by the Flow ID and the crew, so a retry after a
    // timeout that actually dispatched is dropped by the dispatch service.
    const results = await Promise.allSettled(
      order.crews.map((crew) =>
        this.services.dispatchCrew(`${context.flowId}:dispatch:${crew.crewId}`, order.incidentNumber, crew),
      ),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure !== undefined) {
      throw failure.reason;
    }
    dispatchedCrews.set(context, order.crews);
    incidentStatus.set(context, "dispatched");
    return goTo(CompleteIncident, order);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Close the incident with the location, its provider and the dispatched crews as the result."
class CompleteIncident implements Step<DispatchOrder> {
  public readonly inputCodec = dispatchOrderCodec;
  public getStepType(): string {
    return "CompleteIncident";
  }
  public execute(context: Context, order: DispatchOrder): StepDecision {
    const outcome: IncidentOutcome = {
      incidentNumber: order.incidentNumber,
      provider: locationProvider.get(context) as GeocodingProvider,
      location: locationUsed.get(context) as Location,
      dispatchedCrews: order.crews,
    };
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Record that dispatching failed after all retries so dispatchers can act by hand."
class RecordDispatchFailure implements Step<DispatchOrder> {
  public readonly inputCodec = dispatchOrderCodec;
  public getStepType(): string {
    return "RecordDispatchFailure";
  }
  public execute(context: Context, _order: DispatchOrder): StepDecision {
    incidentStatus.set(context, "dispatch-failed");
    return forceFail("the dispatch service kept failing; crews must be dispatched by hand");
  }
}

// --- the Flow ----------------------------------------------------------------
export class EmergencyDispatchFlow implements Flow<IncidentInput> {
  private readonly startGeocoding = new StartGeocoding();
  private readonly geocodeAlpha: GeocodeWithProviderAlpha;
  private readonly geocodeBravo: GeocodeWithProviderBravo;
  private readonly geocodeCharlie: GeocodeWithProviderCharlie;
  private readonly recordGeocodedLocation = new RecordGeocodedLocation();
  private readonly giveUpGeocodingProvider = new GiveUpGeocodingProvider();
  private readonly findNearestStations: FindNearestStations;
  private readonly requestStationCrew: RequestStationCrew;
  private readonly reportStationUnreachable = new ReportStationUnreachable();
  private readonly selectFirstTwoCrews = new SelectFirstTwoCrews();
  private readonly dispatchCrews: DispatchCrews;
  private readonly completeIncident = new CompleteIncident();
  private readonly recordDispatchFailure = new RecordDispatchFailure();

  public constructor(services: ExternalServices) {
    this.geocodeAlpha = new GeocodeWithProviderAlpha(services);
    this.geocodeBravo = new GeocodeWithProviderBravo(services);
    this.geocodeCharlie = new GeocodeWithProviderCharlie(services);
    this.findNearestStations = new FindNearestStations(services);
    this.requestStationCrew = new RequestStationCrew(services);
    this.dispatchCrews = new DispatchCrews(services);
  }

  public getFlowType(): string {
    return "EmergencyDispatchFlow";
  }

  public getSteps(): StepList<IncidentInput> {
    return StepList.startStep(this.startGeocoding).otherSteps(
      this.geocodeAlpha,
      this.geocodeBravo,
      this.geocodeCharlie,
      this.recordGeocodedLocation,
      this.giveUpGeocodingProvider,
      this.findNearestStations,
      this.requestStationCrew,
      this.reportStationUnreachable,
      this.selectFirstTwoCrews,
      this.dispatchCrews,
      this.completeIncident,
      this.recordDispatchFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        incidentStatus,
        incidentAddress,
        locationUsed,
        locationProvider,
        failedGeocodingProviders,
        nearestStations,
        dispatchedCrews,
      ],
      channels: [stationAnswers],
    };
  }

  // dex:field attribute-key:location-provider value-type:string editable:false description:"Provider that found the location"
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return { output: { "location-provider": locationProvider.get(context) ?? null } };
  }

  // dex:field attribute-key:incident-status value-type:string editable:false description:"Incident status" ui-slot:status
  // dex:field attribute-key:incident-address value-type:string editable:false description:"Caller address"
  // dex:field attribute-key:location-used value-type:json editable:false description:"Location used for dispatch"
  // dex:field attribute-key:location-provider value-type:string editable:false description:"Provider that found the location"
  // dex:field attribute-key:dispatched-crews value-type:json editable:false description:"Dispatched crews"
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "incident-status": incidentStatus.get(context) ?? null,
        "incident-address": incidentAddress.get(context) ?? null,
        "location-used": locationUsed.get(context) ?? null,
        "location-provider": locationProvider.get(context) ?? null,
        "dispatched-crews": dispatchedCrews.get(context) ?? null,
      },
    };
  }
}

const viewCodec = jsonCodec<Record<string, unknown>>();
declareRPCMethod(EmergencyDispatchFlow, "getDexSummary", { name: "GetDexSummary", outputCodec: viewCodec });
declareRPCMethod(EmergencyDispatchFlow, "getDexDisplay", { name: "GetDexDisplay", outputCodec: viewCodec });

/** Attributes the controller reads. */
export const incidentAttributes = {
  incidentStatus,
  locationUsed,
  locationProvider,
  dispatchedCrews,
};
export { outcomeCodec };
