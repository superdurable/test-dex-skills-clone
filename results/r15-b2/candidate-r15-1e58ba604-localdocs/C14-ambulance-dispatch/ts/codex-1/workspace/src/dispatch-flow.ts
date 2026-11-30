import {
  type AsyncContext,
  Attribute,
  AttributeMap,
  Channel,
  type Context,
  ExecuteFailure,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  StepList,
  StepMovement,
  type StepOptions,
  Wait,
  deadEnd,
  forceComplete,
  forceFail,
  goTo,
  goToMany,
  jsonCodec,
  stringCodec,
  withCancelingSiblingSteps,
  withCancelingSteps,
} from "@superdurable/dex";
import { stableId } from "./identity.js";
import {
  type CrewOffer,
  type DispatchReceipt,
  type DispatchServices,
  type GeocodingProvider,
  type Location,
  crewCallMs,
  geocodingProviders,
  jsonObject,
  lookupCallMs,
  nonemptyString,
  shortCallMs,
} from "./services.js";

export interface Incident {
  incidentNumber: string;
  address: string;
}

type Phase = "locating" | "finding-stations" | "requesting-crews" | "dispatching" | "dispatched" | "failed";
type CrewPair = [CrewOffer, CrewOffer];
type Slot = "first" | "second";
type DispatchOutcome =
  | { status: "confirmed"; receipt: DispatchReceipt }
  | { status: "unconfirmed"; reference: string };

interface LookupInput {
  incident: Incident;
  provider: GeocodingProvider;
}

interface CrewRequest {
  incidentNumber: string;
  location: Location;
  stationId: string;
}

interface DispatchInput {
  incidentNumber: string;
  location: Location;
  crew: CrewOffer;
  slot: Slot;
}

export function parseIncident(value: unknown): Incident {
  const data = jsonObject(value);
  return {
    incidentNumber: nonemptyString(data.incidentNumber, "incidentNumber").trim(),
    address: nonemptyString(data.address, "address"),
  };
}

const incidentCodec = jsonCodec<Incident>({ typeName: "Incident", decode: parseIncident });
const lookupCodec = jsonCodec<LookupInput>({ typeName: "LookupInput" });
const crewRequestCodec = jsonCodec<CrewRequest>({ typeName: "CrewRequest" });
const dispatchInputCodec = jsonCodec<DispatchInput>({ typeName: "DispatchInput" });
export const incident = new Attribute("incident", incidentCodec);
export const phase = new Attribute<Phase>("phase", jsonCodec<Phase>());
export const locationUsed = new Attribute("location-used", jsonCodec<Location>());
export const selectedCrews = new Attribute("selected-crews", jsonCodec<CrewPair>());
export const dispatchOutcomes = new AttributeMap("dispatch-outcomes", jsonCodec<DispatchOutcome>());
export const failure = new Attribute("failure", stringCodec);

const exhaustedProviders = new Channel("exhausted-geocoders", stringCodec);
const crewOffers = new Channel("crew-offers", jsonCodec<CrewOffer>());
const exhaustedStations = new Channel("exhausted-stations", stringCodec);
const finishedDispatches = new Channel("finished-dispatches", jsonCodec<DispatchOutcome>());

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Start one independent lookup for each geocoding provider."
class StartIncident implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "StartIncident"; }

  execute(context: Context, input: Incident): StepDecision {
    incident.set(context, input);
    phase.set(context, "locating");
    return goToMany(
      ...geocodingProviders.map((provider) => StepMovement.of(LookUpAddress, { incident: input, provider })),
      StepMovement.of(NoLocation, input),
    );
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Record the first usable location and cancel the competing lookups."
class LookUpAddress implements Step<LookupInput> {
  readonly inputCodec = lookupCodec;

  constructor(private readonly services: DispatchServices) {}

  getStepType(): string { return "LookUpAddress"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: lookupCallMs + 10_000,
      heartbeatTimeoutMs: lookupCallMs + 10_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(GeocoderExhausted),
    };
  }

  async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    const location = await this.services.locate(
      input.provider, input.incident.address, input.incident.incidentNumber, context.cancellationSignal,
    );
    locationUsed.set(context, location);
    phase.set(context, "finding-stations");
    return withCancelingSiblingSteps(goTo(FindNearestStations, input.incident), LookUpAddress, NoLocation);
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Report that one geocoding provider exhausted its retries."
class GeocoderExhausted implements Step<LookupInput> {
  readonly inputCodec = lookupCodec;

  getStepType(): string { return "GeocoderExhausted"; }

  execute(context: Context, input: LookupInput): StepDecision {
    exhaustedProviders.publish(context, input.provider);
    return deadEnd();
  }
}

// dex:group group-id:failure group-label:"Record incident failure"
// dex:explanation text:"Fail the incident if all geocoding providers exhaust their retries."
class NoLocation implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "NoLocation"; }

  waitFor(): Wait {
    return Wait.until(exhaustedProviders.forN(geocodingProviders.length));
  }

  execute(context: Context): StepDecision {
    const reason = "All three geocoding providers exhausted their retries";
    phase.set(context, "failed");
    failure.set(context, reason);
    return forceFail(reason);
  }
}

// dex:group group-id:crew group-label:"Select crews"
// dex:explanation text:"Find the five nearest stations and request a crew from each."
class FindNearestStations implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  constructor(private readonly services: DispatchServices) {}

  getStepType(): string { return "FindNearestStations"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: shortCallMs + 5_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(DirectoryExhausted),
    };
  }

  async execute(context: AsyncContext, input: Incident): Promise<StepDecision> {
    const location = locationUsed.get(context);
    if (!location) throw new Error("No committed location for station lookup");
    const stations = await this.services.nearest(location, context.cancellationSignal);
    phase.set(context, "requesting-crews");
    return goToMany(
      ...stations.map((stationId) => StepMovement.of(RequestCrew, {
        incidentNumber: input.incidentNumber, location, stationId,
      })),
      StepMovement.of(SelectCrews, input),
    );
  }
}

// dex:group group-id:crew group-label:"Select crews"
// dex:explanation text:"Fail the incident when the directory cannot supply the five nearest stations."
class DirectoryExhausted implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "DirectoryExhausted"; }

  execute(context: Context): StepDecision {
    const reason = "The station directory exhausted its retries";
    phase.set(context, "failed");
    failure.set(context, reason);
    return forceFail(reason);
  }
}

// dex:group group-id:crew group-label:"Select crews"
// dex:explanation text:"Send one cancellable crew request and report the roster offer."
class RequestCrew implements Step<CrewRequest> {
  readonly inputCodec = crewRequestCodec;

  constructor(private readonly services: DispatchServices) {}

  getStepType(): string { return "RequestCrew"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: crewCallMs + 10_000,
      heartbeatTimeoutMs: crewCallMs + 10_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(StationExhausted),
    };
  }

  async execute(context: AsyncContext, input: CrewRequest): Promise<StepDecision> {
    const offer = await this.services.requestCrew(
      input.stationId, input.incidentNumber, input.location, context.cancellationSignal,
    );
    crewOffers.publish(context, offer);
    return deadEnd();
  }
}

// dex:group group-id:crew group-label:"Select crews"
// dex:explanation text:"Report that one station exhausted its request retries."
class StationExhausted implements Step<CrewRequest> {
  readonly inputCodec = crewRequestCodec;

  getStepType(): string { return "StationExhausted"; }

  execute(context: Context, input: CrewRequest): StepDecision {
    exhaustedStations.publish(context, input.stationId);
    return deadEnd();
  }
}

// dex:group group-id:crew group-label:"Select crews"
// dex:explanation text:"Select the first two offers, withdraw the other requests, and schedule both dispatches."
class SelectCrews implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "SelectCrews"; }

  waitFor(): Wait {
    return Wait.anyOf(crewOffers.forN(2), exhaustedStations.forN(4));
  }

  execute(context: Context, input: Incident): StepDecision {
    const [first, second] = crewOffers.results(context);
    const location = locationUsed.get(context);
    if (!first || !second || !location || first.crewId === second.crewId) {
      const reason = "Could not select two distinct crews";
      phase.set(context, "failed");
      failure.set(context, reason);
      return forceFail(reason);
    }

    selectedCrews.set(context, [first, second]);
    phase.set(context, "dispatching");
    return withCancelingSteps(goToMany(
      StepMovement.of(DispatchCrew, { incidentNumber: input.incidentNumber, location, crew: first, slot: "first" }),
      StepMovement.of(DispatchCrew, { incidentNumber: input.incidentNumber, location, crew: second, slot: "second" }),
      StepMovement.of(FinishIncident, input),
    ), RequestCrew, StationExhausted);
  }
}

function dispatchReference(input: DispatchInput): string {
  return stableId("ambulance", input.incidentNumber, input.crew.crewId);
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Dispatch one selected crew and save its receipt using a stable reference."
class DispatchCrew implements Step<DispatchInput> {
  readonly inputCodec = dispatchInputCodec;

  constructor(private readonly services: DispatchServices) {}

  getStepType(): string { return "DispatchCrew"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: shortCallMs + 5_000,
      executeRetry: { maximumAttempts: 8, maximumIntervalMs: 10_000 },
      executeFailure: ExecuteFailure.proceedTo(DispatchUnconfirmed),
    };
  }

  async execute(context: AsyncContext, input: DispatchInput): Promise<StepDecision> {
    const receipt = await this.services.dispatch(
      input.crew, input.incidentNumber, input.location, dispatchReference(input), context.cancellationSignal,
    );
    const result: DispatchOutcome = { status: "confirmed", receipt };
    dispatchOutcomes.set(context, input.slot, result);
    finishedDispatches.publish(context, result);
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Record the stable reference when the dispatch outcome remains unconfirmed."
class DispatchUnconfirmed implements Step<DispatchInput> {
  readonly inputCodec = dispatchInputCodec;

  getStepType(): string { return "DispatchUnconfirmed"; }

  execute(context: Context, input: DispatchInput): StepDecision {
    const result: DispatchOutcome = { status: "unconfirmed", reference: dispatchReference(input) };
    dispatchOutcomes.set(context, input.slot, result);
    finishedDispatches.publish(context, result);
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Close the incident after both dispatches reach an outcome."
class FinishIncident implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "FinishIncident"; }

  waitFor(): Wait {
    return Wait.until(finishedDispatches.forN(2));
  }

  execute(context: Context): StepDecision {
    const outcomes = finishedDispatches.results(context);
    if (outcomes.some((outcome) => outcome.status === "unconfirmed")) {
      const reason = "A selected crew's dispatch could not be confirmed";
      phase.set(context, "failed");
      failure.set(context, reason);
      return forceFail(reason);
    }
    phase.set(context, "dispatched");
    return forceComplete();
  }
}

export class AmbulanceDispatchFlow implements Flow<Incident> {
  private readonly startIncident = new StartIncident();
  private readonly lookUpAddress: LookUpAddress;
  private readonly geocoderExhausted = new GeocoderExhausted();
  private readonly noLocation = new NoLocation();
  private readonly findNearestStations: FindNearestStations;
  private readonly directoryExhausted = new DirectoryExhausted();
  private readonly requestCrew: RequestCrew;
  private readonly stationExhausted = new StationExhausted();
  private readonly selectCrews = new SelectCrews();
  private readonly dispatchCrew: DispatchCrew;
  private readonly dispatchUnconfirmed = new DispatchUnconfirmed();
  private readonly finishIncident = new FinishIncident();

  constructor(services: DispatchServices) {
    this.lookUpAddress = new LookUpAddress(services);
    this.findNearestStations = new FindNearestStations(services);
    this.requestCrew = new RequestCrew(services);
    this.dispatchCrew = new DispatchCrew(services);
  }

  getFlowType(): string { return "AmbulanceDispatch"; }

  getSteps(): StepList<Incident> {
    return StepList.startStep(this.startIncident).otherSteps(
      this.lookUpAddress,
      this.geocoderExhausted,
      this.noLocation,
      this.findNearestStations,
      this.directoryExhausted,
      this.requestCrew,
      this.stationExhausted,
      this.selectCrews,
      this.dispatchCrew,
      this.dispatchUnconfirmed,
      this.finishIncident,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [incident, phase, locationUsed, selectedCrews, failure, dispatchOutcomes],
      channels: [exhaustedProviders, crewOffers, exhaustedStations, finishedDispatches],
    };
  }
}
