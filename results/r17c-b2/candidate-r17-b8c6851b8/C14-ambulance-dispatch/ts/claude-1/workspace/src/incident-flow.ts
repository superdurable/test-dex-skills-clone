import {
  Attribute, AttributeMap, Channel, ExecuteFailure, Wait, StepList, StepRef, StepMovement,
  goTo, goToMany, deadEnd, gracefulComplete, forceFail, jsonCodec, stringCodec, int64Codec, doubleCodec,
  withCancelingSiblingSteps, withCancelingSteps, rpc,
  type Context, type AsyncContext, type Flow, type Step, type StepDecision, type StepOptions, type PersistenceSchema, type RPCResult,
} from "@superdurable/dex";
import {
  PROVIDERS, locate, nearestStations, requestCrew, dispatchCrew,
  type Provider, type Location, type StationRef, type CrewAnswer,
} from "./services.js";

export interface IncidentInput {
  readonly incidentNumber: string;
  readonly address: string;
}
export interface Dispatched extends CrewAnswer {
  readonly dispatchNumber?: string;
  readonly failed?: string;
}
export interface IncidentState {
  readonly status: string;
  readonly address?: string;
  readonly location?: Location;
  readonly stations: readonly StationRef[];
  readonly selectedCrews: readonly CrewAnswer[];
  readonly dispatched: readonly Dispatched[];
}

const obj = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (v) => v as T });

const incidentCodec = obj<IncidentInput>("IncidentInput");
const locationCodec = obj<Location>("Location");
const lookupCodec = obj<{ incident: IncidentInput; provider: Provider }>("LookupInput");
const locatedCodec = obj<{ incident: IncidentInput; location: Location }>("Located");
const crewReqCodec = obj<{ incident: IncidentInput; location: Location; stationId: string }>("CrewRequestInput");
const dispatchInCodec = obj<{ incident: IncidentInput; location: Location; crew: CrewAnswer }>("DispatchInput");
const crewCodec = obj<CrewAnswer>("CrewAnswer");
const dispatchedCodec = obj<Dispatched>("Dispatched");
const stationsCodec = obj<StationRef[]>("Stations");
const crewsCodec = obj<CrewAnswer[]>("Crews");

const status = new Attribute("status", stringCodec);
const addressAttr = new Attribute("address", stringCodec);
const locationAttr = new Attribute("location", locationCodec);
const stationsAttr = new Attribute("stations", stationsCodec);
const selectedAttr = new Attribute("selected-crews", crewsCodec);
const failedLookups = new Attribute("failed-lookups", int64Codec);
const dispatchedMap = new AttributeMap("dispatched", dispatchedCodec);
const crewAnswers = new Channel("crew-answers", crewCodec);
const dispatchDone = new Channel("dispatch-done", stringCodec);

const LOOKUP_STEPS = PROVIDERS.map((p) => `Lookup-${p}`);
const lookupRefs = LOOKUP_STEPS.map((s) => new StepRef(s));
const MINUTE = 60_000;

// 1. Fan out one lookup per provider.
class StartLocating implements Step<IncidentInput> {
  public readonly inputCodec = incidentCodec;
  getStepType() { return "StartLocating"; }
  execute(context: Context, incident: IncidentInput): StepDecision {
    status.set(context, "locating");
    addressAttr.set(context, incident.address);
    return goToMany(...PROVIDERS.map((p, i) => StepMovement.of(lookupRefs[i], { incident, provider: p })));
  }
}

// 2. One Step per provider. The first to commit wins; Dex cancels the siblings,
// which aborts their open HTTP requests (ends billing).
class Lookup implements Step<{ incident: IncidentInput; provider: Provider }> {
  public readonly inputCodec = lookupCodec;
  constructor(private readonly provider: Provider) {}
  getStepType() { return `Lookup-${this.provider}`; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 4 * MINUTE,
      heartbeatTimeoutMs: 4 * MINUTE,
      executeRetry: { maximumAttempts: 4, totalDurationMs: 15 * MINUTE },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("LookupGaveUp")),
    };
  }
  async execute(context: AsyncContext, input: { incident: IncidentInput; provider: Provider }): Promise<StepDecision> {
    const location = await locate(this.provider, input.incident.incidentNumber, input.incident.address, context.cancellationSignal);
    locationAttr.set(context, location);
    status.set(context, "located");
    const others = lookupRefs.filter((r) => r.stepType !== this.getStepType());
    return withCancelingSiblingSteps(goTo(new StepRef("FindStations"), { incident: input.incident, location }), ...others);
  }
}

// A provider that keeps failing is given up on; the others still count.
class LookupGaveUp implements Step<{ incident: IncidentInput; provider: Provider }> {
  public readonly inputCodec = lookupCodec;
  getStepType() { return "LookupGaveUp"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [failedLookups.lock()] }; }
  execute(context: Context, input: { incident: IncidentInput; provider: Provider }): StepDecision {
    const n = Number(failedLookups.get(context)) + 1;
    failedLookups.set(context, BigInt(n));
    if (n >= PROVIDERS.length) {
      status.set(context, "location-failed");
      return forceFail(`no geocoding provider could locate incident ${input.incident.incidentNumber}`);
    }
    return deadEnd();
  }
}

// 3. Ask the station directory, then ask all five stations for a crew.
class FindStations implements Step<{ incident: IncidentInput; location: Location }> {
  public readonly inputCodec = locatedCodec;
  getStepType() { return "FindStations"; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: MINUTE, heartbeatTimeoutMs: MINUTE }; }
  async execute(context: AsyncContext, input: { incident: IncidentInput; location: Location }): Promise<StepDecision> {
    const stations = await nearestStations(input.location.latitude, input.location.longitude, context.cancellationSignal);
    stationsAttr.set(context, stations);
    status.set(context, "requesting-crews");
    return goToMany(
      StepMovement.of(new StepRef("AwaitCrews"), input),
      ...stations.map((s) => StepMovement.of(new StepRef("CrewRequest"), { ...input, stationId: s.stationId })),
    );
  }
}

// Each station request is its own Step so Dex can withdraw it (cancel closes the connection).
class CrewRequest implements Step<{ incident: IncidentInput; location: Location; stationId: string }> {
  public readonly inputCodec = crewReqCodec;
  getStepType() { return "CrewRequest"; }
  getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 6 * MINUTE, heartbeatTimeoutMs: 6 * MINUTE, executeRetry: { maximumAttempts: 5, totalDurationMs: 30 * MINUTE } };
  }
  async execute(context: AsyncContext, input: { incident: IncidentInput; location: Location; stationId: string }): Promise<StepDecision> {
    const answer = await requestCrew(input.stationId, input.incident.incidentNumber, input.location.latitude, input.location.longitude, context.cancellationSignal);
    crewAnswers.publish(context, answer);
    return deadEnd();
  }
}

// 4. As soon as two answers are in: dispatch both, withdraw all other requests.
class AwaitCrews implements Step<{ incident: IncidentInput; location: Location }> {
  public readonly inputCodec = locatedCodec;
  getStepType() { return "AwaitCrews"; }
  waitFor(_c: Context, _i: { incident: IncidentInput; location: Location }): Wait { return Wait.until(crewAnswers.forN(2)); }
  execute(context: Context, input: { incident: IncidentInput; location: Location }): StepDecision {
    const crews = crewAnswers.results(context);
    selectedAttr.set(context, [...crews]);
    status.set(context, "dispatching");
    const decision = goToMany(
      ...crews.map((crew) => StepMovement.of(new StepRef("DispatchCrew"), { incident: input.incident, location: input.location, crew })),
      StepMovement.of(new StepRef("AwaitDispatched"), crews.length),
    );
    return withCancelingSteps(decision, new StepRef("CrewRequest"));
  }
}

class DispatchCrew implements Step<{ incident: IncidentInput; location: Location; crew: CrewAnswer }> {
  public readonly inputCodec = dispatchInCodec;
  getStepType() { return "DispatchCrew"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
      executeRetry: { maximumAttempts: 10, totalDurationMs: 60 * MINUTE },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("DispatchFailed")),
    };
  }
  async execute(context: AsyncContext, input: { incident: IncidentInput; location: Location; crew: CrewAnswer }): Promise<StepDecision> {
    // Stable reference: a repeat/retry (also after a 504 timeout-after-apply) is dropped by the service.
    const reference = `${input.incident.incidentNumber}:${input.crew.stationId}:${input.crew.crewId}`;
    const dispatchNumber = await dispatchCrew(reference, input.incident.incidentNumber, input.crew, input.location.latitude, input.location.longitude, context.cancellationSignal);
    dispatchedMap.set(context, input.crew.stationId, { ...input.crew, dispatchNumber });
    dispatchDone.publish(context, input.crew.stationId);
    return deadEnd();
  }
}

class DispatchFailed implements Step<{ incident: IncidentInput; location: Location; crew: CrewAnswer }> {
  public readonly inputCodec = dispatchInCodec;
  getStepType() { return "DispatchFailed"; }
  execute(context: Context, input: { incident: IncidentInput; location: Location; crew: CrewAnswer }): StepDecision {
    dispatchedMap.set(context, input.crew.stationId, { ...input.crew, failed: context.recoveryError?.detail ?? "dispatch failed" });
    dispatchDone.publish(context, input.crew.stationId);
    return deadEnd();
  }
}

class AwaitDispatched implements Step<number> {
  public readonly inputCodec = doubleCodec;
  getStepType() { return "AwaitDispatched"; }
  waitFor(_c: Context, count: number): Wait { return Wait.until(dispatchDone.forN(count)); }
  execute(context: Context, _count: number): StepDecision {
    status.set(context, "dispatched");
    return gracefulComplete("dispatched");
  }
}

export class IncidentFlow implements Flow<IncidentInput> {
  private readonly start = new StartLocating();
  private readonly lookups = PROVIDERS.map((p) => new Lookup(p));
  private readonly others = [new LookupGaveUp(), new FindStations(), new CrewRequest(), new AwaitCrews(), new DispatchCrew(), new DispatchFailed(), new AwaitDispatched()];
  getFlowType() { return "IncidentFlow"; }
  getSteps(): StepList<IncidentInput> {
    return StepList.startStep(this.start).otherSteps(...this.lookups, ...this.others);
  }
  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [status, addressAttr, locationAttr, stationsAttr, selectedAttr, failedLookups, dispatchedMap],
      channels: [crewAnswers, dispatchDone],
    };
  }

  // Read-only view for dispatchers.
  @rpc({ outputCodec: obj<IncidentState>("IncidentState"), loadAttributeMaps: [dispatchedMap] })
  public getIncidentState(context: Context): RPCResult<IncidentState> {
    const dispatched = dispatchedMap.getAllInstanceKeys(context).map((k) => dispatchedMap.get(context, k)!);
    return {
      output: {
        status: status.get(context) ?? "new",
        address: addressAttr.get(context),
        location: locationAttr.get(context),
        stations: stationsAttr.get(context) ?? [],
        selectedCrews: selectedAttr.get(context) ?? [],
        dispatched,
      },
    };
  }
}
