import { createHash } from "node:crypto";
import {
  Attribute, AttributeMap, Channel, ExecuteFailure, StepList, StepMovement, Wait,
  deadEnd, forceComplete, forceFail, goTo, goToMany, jsonCodec, stringCodec, voidCodec,
  withCancelingSiblingSteps,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  EmergencyServices, providers,
  type Crew, type DispatchReceipt, type Location, type Provider,
} from "./services.js";

export interface Incident {
  incident_number: string;
  address: string;
}

export function parseIncident(value: unknown): Incident {
  const candidate = value as Partial<Incident> | null;
  if (typeof candidate?.incident_number !== "string" || !candidate.incident_number.trim() ||
      typeof candidate.address !== "string" || !candidate.address.trim()) {
    throw new TypeError("incident_number and address must be non-empty strings");
  }
  return { incident_number: candidate.incident_number.trim(), address: candidate.address };
}

type Phase = "locating" | "finding_stations" | "requesting_crews" | "dispatching" | "dispatched" | "failed";
type Assignment = { slot: "first" | "second"; crew: Crew; reference: string };
type DispatchOutcome =
  | { status: "confirmed"; receipt: DispatchReceipt }
  | { status: "unconfirmed" };

const incidentCodec = jsonCodec<Incident>({ typeName: "Incident", decode: parseIncident });
const providerInputCodec = jsonCodec<{ provider: Provider }>();
const assignmentCodec = jsonCodec<Assignment>();

export const incidentInput = new Attribute("incident", incidentCodec);
export const phase = new Attribute<Phase>("phase", jsonCodec<Phase>());
export const locationUsed = new Attribute("location-used", jsonCodec<Location>());
export const selectedCrews = new Attribute("selected-crews", jsonCodec<[Assignment, Assignment]>());
export const dispatchOutcomes = new AttributeMap("dispatch-outcomes", jsonCodec<DispatchOutcome>());
export const failure = new Attribute("failure", stringCodec);

const unavailableProviders = new Channel("unavailable-providers", stringCodec);
const dispatchFinished = new Channel("dispatch-finished", stringCodec);
const stationInputCodec = jsonCodec<{ stations: string[] }>();

function required<T>(attribute: Attribute<T>, context: Context): T {
  const value = attribute.get(context);
  if (value === undefined) throw new Error(`Missing ${attribute.name}`);
  return value;
}

function assignment(incident: Incident, slot: Assignment["slot"], crew: Crew): Assignment {
  const key = JSON.stringify([incident.incident_number, crew.crew_id]);
  const reference = `ambulance-${createHash("sha256").update(key).digest("hex")}`;
  return { slot, crew, reference };
}

// dex:group group-id:locating group-label:"Locate incident"
// dex:explanation text:"Start one lookup at each address provider."
class BeginIncident implements Step<Incident> {
  readonly inputCodec = incidentCodec;

  getStepType(): string { return "BeginIncident"; }

  execute(context: Context, input: Incident): StepDecision {
    incidentInput.set(context, input);
    phase.set(context, "locating");
    return goToMany(
      StepMovement.of(LocateAddress, { provider: providers[0] }),
      StepMovement.of(LocateAddress, { provider: providers[1] }),
      StepMovement.of(LocateAddress, { provider: providers[2] }),
      StepMovement.of(NoLocation, undefined),
    );
  }
}

// dex:group group-id:locating group-label:"Locate incident"
// dex:explanation text:"Use the first successful location and cancel the competing geocoding calls."
class LocateAddress implements Step<{ provider: Provider }> {
  readonly inputCodec = providerInputCodec;

  constructor(private readonly services: EmergencyServices) {}

  getStepType(): string { return "LocateAddress"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 195_000,
      heartbeatTimeoutMs: 195_000,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordProviderFailure),
    };
  }

  async execute(context: Context, { provider }: { provider: Provider }): Promise<StepDecision> {
    const location = await this.services.locate(provider, required(incidentInput, context), context.cancellationSignal);
    locationUsed.set(context, { ...location, provider });
    phase.set(context, "finding_stations");
    return withCancelingSiblingSteps(goTo(FindStations, undefined), LocateAddress, NoLocation);
  }
}

// dex:group group-id:locating group-label:"Locate incident"
// dex:explanation text:"Record that one geocoding provider has exhausted its attempts."
class RecordProviderFailure implements Step<{ provider: Provider }> {
  readonly inputCodec = providerInputCodec;

  getStepType(): string { return "RecordProviderFailure"; }

  execute(context: Context, { provider }: { provider: Provider }): StepDecision {
    unavailableProviders.publish(context, provider);
    return deadEnd();
  }
}

// dex:group group-id:locating group-label:"Locate incident"
// dex:explanation text:"Fail the incident if all three geocoding providers exhaust their attempts."
class NoLocation implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "NoLocation"; }

  waitFor(): Wait { return Wait.until(unavailableProviders.forN(3)); }

  execute(context: Context): StepDecision {
    const reason = "All three geocoding providers exhausted their attempts";
    failure.set(context, reason);
    phase.set(context, "failed");
    return forceFail(reason);
  }
}

// dex:group group-id:rostering group-label:"Find crews"
// dex:explanation text:"Find the five ambulance stations nearest to the committed location."
class FindStations implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: EmergencyServices) {}

  getStepType(): string { return "FindStations"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 3 },
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    const stations = await this.services.nearest(required(locationUsed, context), context.cancellationSignal);
    phase.set(context, "requesting_crews");
    return goTo(RequestCrews, { stations });
  }
}

// dex:group group-id:rostering group-label:"Find crews"
// dex:explanation text:"Accept the first two crew offers and withdraw all outstanding requests."
class RequestCrews implements Step<{ stations: string[] }> {
  readonly inputCodec = stationInputCodec;

  constructor(private readonly services: EmergencyServices) {}

  getStepType(): string { return "RequestCrews"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 315_000,
      heartbeatTimeoutMs: 315_000,
      executeRetry: { maximumAttempts: 3 },
    };
  }

  async execute(context: Context, { stations }: { stations: string[] }): Promise<StepDecision> {
    const incident = required(incidentInput, context);
    const location = required(locationUsed, context);
    const [firstCrew, secondCrew] = await this.services.firstTwoCrews(
      stations, incident, location, context.cancellationSignal,
    );
    const first = assignment(incident, "first", firstCrew);
    const second = assignment(incident, "second", secondCrew);
    selectedCrews.set(context, [first, second]);
    phase.set(context, "dispatching");
    return goToMany(
      StepMovement.of(DispatchCrew, first),
      StepMovement.of(DispatchCrew, second),
      StepMovement.of(FinishDispatch, undefined),
    );
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Dispatch one selected crew with its durable deduplication reference."
class DispatchCrew implements Step<Assignment> {
  readonly inputCodec = assignmentCodec;

  constructor(private readonly services: EmergencyServices) {}

  getStepType(): string { return "DispatchCrew"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 8, maximumIntervalMs: 5_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordUnconfirmedDispatch),
    };
  }

  async execute(context: Context, assignment: Assignment): Promise<StepDecision> {
    const receipt = await this.services.dispatch(
      required(incidentInput, context), required(locationUsed, context),
      assignment.crew, assignment.reference, context.cancellationSignal,
    );
    dispatchOutcomes.set(context, assignment.slot, { status: "confirmed", receipt });
    dispatchFinished.publish(context, "confirmed");
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Record that a crew's dispatch remains unconfirmed after retries."
class RecordUnconfirmedDispatch implements Step<Assignment> {
  readonly inputCodec = assignmentCodec;

  getStepType(): string { return "RecordUnconfirmedDispatch"; }

  execute(context: Context, assignment: Assignment): StepDecision {
    dispatchOutcomes.set(context, assignment.slot, { status: "unconfirmed" });
    dispatchFinished.publish(context, "unconfirmed");
    return deadEnd();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Close the incident after both dispatch attempts have confirmed or exhausted retries."
class FinishDispatch implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "FinishDispatch"; }

  waitFor(): Wait { return Wait.until(dispatchFinished.forN(2)); }

  execute(context: Context): StepDecision {
    if (dispatchFinished.results(context).includes("unconfirmed")) {
      const reason = "At least one crew dispatch remains unconfirmed after retries";
      failure.set(context, reason);
      phase.set(context, "failed");
      return forceFail(reason);
    }
    phase.set(context, "dispatched");
    return forceComplete();
  }
}

export class AmbulanceDispatch implements Flow<Incident> {
  private readonly beginIncident = new BeginIncident();
  private readonly locateAddress: LocateAddress;
  private readonly recordProviderFailure = new RecordProviderFailure();
  private readonly noLocation = new NoLocation();
  private readonly findStations: FindStations;
  private readonly requestCrews: RequestCrews;
  private readonly dispatchCrew: DispatchCrew;
  private readonly recordUnconfirmedDispatch = new RecordUnconfirmedDispatch();
  private readonly finishDispatch = new FinishDispatch();

  constructor(services: EmergencyServices) {
    this.locateAddress = new LocateAddress(services);
    this.findStations = new FindStations(services);
    this.requestCrews = new RequestCrews(services);
    this.dispatchCrew = new DispatchCrew(services);
  }

  getFlowType(): string { return "AmbulanceDispatch"; }

  getSteps(): StepList<Incident> {
    return StepList.startStep(this.beginIncident).otherSteps(
      this.locateAddress, this.recordProviderFailure, this.noLocation, this.findStations,
      this.requestCrews, this.dispatchCrew, this.recordUnconfirmedDispatch, this.finishDispatch,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [incidentInput, phase, locationUsed, selectedCrews, failure, dispatchOutcomes],
      channels: [unavailableProviders, dispatchFinished],
    };
  }
}
