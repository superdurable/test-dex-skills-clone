import { createHash } from "node:crypto";
import {
  Attribute,
  AttributeMap,
  Channel,
  ExecuteFailure,
  StepList,
  StepMovement,
  Wait,
  booleanCodec,
  deadEnd,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { firstResponses, geocoders } from "./services.js";
import type { Crew, DispatchServices, Location, Receipt } from "./services.js";

export interface Incident {
  incident_number: string;
  address: string;
}

type Stage = "locating" | "finding_stations" | "requesting_crews" | "dispatching" | "dispatched" | "needs_attention";

interface IncidentState {
  incident: Incident;
  stage: Stage;
  location?: Location;
  station_ids?: string[];
  selected_crews?: Crew[];
  error?: string;
}

type DispatchOutcome =
  | { crew: Crew; status: "dispatched"; receipt: Receipt }
  | { crew: Crew; status: "unconfirmed"; reference: string };

interface DispatchJob {
  slot: "first" | "second";
  crew: Crew;
  reference: string;
}

export const incidentState = new Attribute("incident-state", jsonCodec<IncidentState>());
export const dispatchOutcomes = new AttributeMap("dispatch-outcomes", jsonCodec<DispatchOutcome>());
const dispatchFinished = new Channel("dispatch-finished", booleanCodec);
const incidentCodec = jsonCodec<Incident>();
const jobCodec = jsonCodec<DispatchJob>();

function readState(context: Context): IncidentState {
  const state = incidentState.get(context);
  if (state === undefined) throw new Error("Incident state is missing");
  return state;
}

function requireLocation(state: IncidentState): Location {
  if (!state.location) throw new Error("Incident location is missing");
  return state.location;
}

function makeJob(incident: Incident, slot: DispatchJob["slot"], crew: Crew): DispatchJob {
  const hash = createHash("sha256")
    .update(JSON.stringify([incident.incident_number, crew.crew_id]))
    .digest("hex");
  return { slot, crew, reference: `ambulance-${hash}` };
}

// dex:group group-id:location group-label:"Locate incident"
// dex:explanation text:"Use the first successful geocoder response and close the remaining lookups."
class LocateAddress implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  constructor(private readonly services: () => DispatchServices) {}

  getStepType(): string { return "LocateAddress"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 565_000,
      heartbeatTimeoutMs: 565_000,
      executeDurability: "sync",
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordIncidentFailure),
    };
  }

  async execute(context: AsyncContext, incident: Incident): Promise<StepDecision> {
    const getServices = this.services;
    const services = getServices();
    let locations: Location[];
    try {
      locations = await firstResponses(
        geocoders.map((provider) => (signal) => services.locate(provider, incident, signal)),
        1,
        context.cancellationSignal,
      );
    } catch (error) {
      if (error instanceof AggregateError) return goTo(RecordIncidentFailure, incident);
      throw error;
    }
    const [location] = locations;
    if (!location) throw new Error("A location is required");
    incidentState.set(context, { incident, stage: "finding_stations", location });
    return goTo(FindNearestStations, incident);
  }
}

// dex:group group-id:crew-selection group-label:"Select crews"
// dex:explanation text:"Find the five nearest stations to the selected location."
class FindNearestStations implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  constructor(private readonly services: () => DispatchServices) {}

  getStepType(): string { return "FindNearestStations"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeDurability: "sync",
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordIncidentFailure),
    };
  }

  async execute(context: AsyncContext, incident: Incident): Promise<StepDecision> {
    const state = readState(context);
    const getServices = this.services;
    const station_ids = await getServices().nearestStations(requireLocation(state), context.cancellationSignal);
    incidentState.set(context, { ...state, stage: "requesting_crews", station_ids });
    return goTo(RequestCrews, incident);
  }
}

// dex:group group-id:crew-selection group-label:"Select crews"
// dex:explanation text:"Select the first two responding stations and withdraw the outstanding requests."
class RequestCrews implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  constructor(private readonly services: () => DispatchServices) {}

  getStepType(): string { return "RequestCrews"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 315_000,
      heartbeatTimeoutMs: 315_000,
      executeDurability: "sync",
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordIncidentFailure),
    };
  }

  async execute(context: AsyncContext, incident: Incident): Promise<StepDecision> {
    const state = readState(context);
    const location = requireLocation(state);
    const getServices = this.services;
    const services = getServices();
    if (state.station_ids?.length !== 5) throw new Error("Five station IDs are required");
    const [first, second] = await firstResponses(
      state.station_ids.map((stationId) => (signal) => services.requestCrew(stationId, incident, location, signal)),
      2,
      context.cancellationSignal,
    );
    if (!first || !second) throw new Error("Two crews are required");
    incidentState.set(context, { ...state, stage: "dispatching", selected_crews: [first, second] });
    return goToMany(
      StepMovement.of(DispatchCrew, makeJob(incident, "first", first)),
      StepMovement.of(DispatchCrew, makeJob(incident, "second", second)),
      StepMovement.of(FinalizeDispatch, incident),
    );
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Send one selected crew, replaying the same dispatch reference on every attempt."
class DispatchCrew implements Step<DispatchJob> {
  readonly inputCodec = jobCodec;

  constructor(private readonly services: () => DispatchServices) {}

  getStepType(): string { return "DispatchCrew"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeDurability: "sync",
      executeRetry: { maximumAttempts: 8, maximumIntervalMs: 10_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordUnconfirmedDispatch),
    };
  }

  async execute(context: AsyncContext, job: DispatchJob): Promise<StepDecision> {
    const state = readState(context);
    const getServices = this.services;
    const receipt = await getServices().dispatchCrew(
      state.incident, requireLocation(state), job.crew, job.reference, context.cancellationSignal,
    );
    dispatchOutcomes.set(context, job.slot, { crew: job.crew, status: "dispatched", receipt });
    dispatchFinished.publish(context, true);
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Record a dispatch that the service did not confirm after retries."
class RecordUnconfirmedDispatch implements Step<DispatchJob> {
  readonly inputCodec = jobCodec;

  getStepType(): string { return "RecordUnconfirmedDispatch"; }

  execute(context: Context, job: DispatchJob): StepDecision {
    dispatchOutcomes.set(context, job.slot, { crew: job.crew, status: "unconfirmed", reference: job.reference });
    dispatchFinished.publish(context, false);
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Close the incident after both dispatch outcomes have been recorded."
class FinalizeDispatch implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "FinalizeDispatch"; }

  waitFor(): Wait {
    return Wait.until(dispatchFinished.forN(2));
  }

  execute(context: Context): StepDecision {
    const state = readState(context);
    if (dispatchFinished.results(context).every((confirmed) => confirmed)) {
      incidentState.set(context, { ...state, stage: "dispatched" });
      return gracefulComplete();
    }
    const error = "One or more dispatches could not be confirmed";
    incidentState.set(context, { ...state, stage: "needs_attention", error });
    return forceFail(error);
  }
}

// dex:group group-id:location group-label:"Locate incident"
// dex:explanation text:"Record the stage that could not finish and close the incident for dispatcher attention."
class RecordIncidentFailure implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "RecordIncidentFailure"; }

  execute(context: Context, incident: Incident): StepDecision {
    const state = incidentState.get(context) ?? { incident, stage: "locating" };
    const errors: Partial<Record<Stage, string>> = {
      locating: "No geocoder returned a usable location",
      finding_stations: "The station directory could not provide five stations",
      requesting_crews: "Fewer than two stations returned usable offers",
    };
    const error = errors[state.stage] ?? "Incident could not be processed";
    incidentState.set(context, { ...state, stage: "needs_attention", error });
    return forceFail(error);
  }
}

export class AmbulanceDispatch implements Flow<Incident> {
  private readonly locateAddress: LocateAddress;
  private readonly findNearestStations: FindNearestStations;
  private readonly requestCrews: RequestCrews;
  private readonly dispatchCrew: DispatchCrew;
  private readonly finalizeDispatch = new FinalizeDispatch();
  private readonly recordIncidentFailure = new RecordIncidentFailure();
  private readonly recordUnconfirmedDispatch = new RecordUnconfirmedDispatch();

  constructor(services: () => DispatchServices) {
    this.locateAddress = new LocateAddress(services);
    this.findNearestStations = new FindNearestStations(services);
    this.requestCrews = new RequestCrews(services);
    this.dispatchCrew = new DispatchCrew(services);
  }

  getFlowType(): string { return "AmbulanceDispatch"; }

  getSteps(): StepList<Incident> {
    return StepList.startStep(this.locateAddress).otherSteps(
      this.findNearestStations,
      this.requestCrews,
      this.dispatchCrew,
      this.finalizeDispatch,
      this.recordIncidentFailure,
      this.recordUnconfirmedDispatch,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [incidentState, dispatchOutcomes], channels: [dispatchFinished] };
  }
}
