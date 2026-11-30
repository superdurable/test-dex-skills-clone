import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, StepRef, Wait,
  deadEnd, forceFail, goTo, goToMany, gracefulComplete, jsonCodec, withCancelingSteps,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  GEO_PROVIDERS, dispatchCrew, locate, nearestStations, requestCrew,
  type CrewAnswer, type DispatchResult, type GeoLocation,
} from "./services.js";

// ---------- shared types and state ----------

export interface IncidentInput { readonly incidentNumber: string; readonly address: string }
interface LookupInput { readonly incidentNumber: string; readonly address: string; readonly provider: string }
interface GeoOutcome { readonly provider: string; readonly ok: boolean; readonly location?: GeoLocation }
interface Located { readonly incidentNumber: string; readonly location: GeoLocation }
interface CrewRequestInput { readonly incidentNumber: string; readonly stationId: string; readonly latitude: number; readonly longitude: number }
interface AwaitCrewsInput { readonly incidentNumber: string; readonly latitude: number; readonly longitude: number; readonly stationCount: number }
interface CrewOutcome { readonly stationId: string; readonly ok: boolean; readonly crew?: CrewAnswer }
interface DispatchInput { readonly incidentNumber: string; readonly slot: number; readonly crew: CrewAnswer; readonly latitude: number; readonly longitude: number }
interface DispatchOutcome { readonly crewId: string; readonly ok: boolean }
interface AwaitDispatchInput { readonly expected: number }

export interface DispatchRecord { readonly ok: boolean; readonly crew: CrewAnswer; readonly result?: DispatchResult; readonly error?: string }

const json = <T>(typeName: string) => jsonCodec<T>({ typeName, decode: (v) => v as T });

export const incidentCodec = json<IncidentInput>("IncidentInput");
export const status = new Attribute("status", json<string>("Status"));
export const incidentAttr = new Attribute("incident", incidentCodec);
export const location = new Attribute("location", json<GeoLocation>("GeoLocation"));
export const geoGivenUp = new Attribute("geo-given-up", json<string[]>("ProviderList"));
export const stations = new Attribute("stations", json<string[]>("StationList"));
export const crewAnswers = new Attribute("crew-answers", json<CrewAnswer[]>("CrewAnswers"));
export const crewFailures = new Attribute("crew-failures", json<string[]>("StationList"));
export const selectedCrews = new Attribute("selected-crews", json<CrewAnswer[]>("CrewAnswers"));
export const dispatch1 = new Attribute("dispatch-1", json<DispatchRecord>("DispatchRecord"));
export const dispatch2 = new Attribute("dispatch-2", json<DispatchRecord>("DispatchRecord"));
const dispatchSlots = [dispatch1, dispatch2];
const geoOutcomes = new Channel("geo-outcomes", json<GeoOutcome>("GeoOutcome"));
const crewOutcomes = new Channel("crew-outcomes", json<CrewOutcome>("CrewOutcome"));
const dispatchOutcomes = new Channel("dispatch-outcomes", json<DispatchOutcome>("DispatchOutcome"));

const CREWS_NEEDED = 2;

// ---------- Steps ----------

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Starts one lookup per geocoding provider and a collector that takes the first location."
class StartLocating implements Step<IncidentInput> {
  public readonly inputCodec = incidentCodec;
  public getStepType(): string { return "StartLocating"; }
  public execute(context: Context, input: IncidentInput): StepDecision {
    status.set(context, "LOCATING");
    incidentAttr.set(context, input);
    geoGivenUp.set(context, []);
    return goToMany(
      StepMovement.of(new StepRef("LookupAtlasGeo"), { ...input, provider: "atlas-geo" }),
      StepMovement.of(new StepRef("LookupBeaconMaps"), { ...input, provider: "beacon-maps" }),
      StepMovement.of(new StepRef("LookupCompassLocate"), { ...input, provider: "compass-locate" }),
      StepMovement.of(new StepRef("AwaitLocation"), input),
    );
  }
}

const lookupInputCodec = json<LookupInput>("LookupInput");
// A lookup answers within 3 minutes; heartbeat timeout covers the silent call.
const lookupOptions: StepOptions = {
  executeMethodTimeoutMs: 200_000,
  heartbeatTimeoutMs: 200_000,
  executeRetry: { maximumAttempts: 4, initialIntervalMs: 2_000, maximumIntervalMs: 30_000, totalDurationMs: 20 * 60_000 },
  executeFailure: ExecuteFailure.proceedTo(new StepRef("GaveUpOnProvider")),
};

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Asks one geocoding provider for the location; cancelling it closes the open request."
class LookupStep implements Step<LookupInput> {
  public readonly inputCodec = lookupInputCodec;
  public constructor(private readonly type: string) {}
  public getStepType(): string { return this.type; }
  public getStepOptions(): StepOptions { return lookupOptions; }
  public async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    const found = await locate(input.provider, input.address, input.incidentNumber, context.cancellationSignal);
    geoOutcomes.publish(context, { provider: input.provider, ok: true, location: found });
    return deadEndDecision();
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Reports that a provider kept failing and is given up on."
class GaveUpOnProvider implements Step<LookupInput> {
  public readonly inputCodec = lookupInputCodec;
  public getStepType(): string { return "GaveUpOnProvider"; }
  public execute(context: Context, input: LookupInput): StepDecision {
    geoOutcomes.publish(context, { provider: input.provider, ok: false });
    return deadEndDecision();
  }
}

// dex:group group-id:locate group-label:"Locate address"
// dex:explanation text:"Takes the first location returned and cancels the remaining lookups at once."
class AwaitLocation implements Step<IncidentInput> {
  public readonly inputCodec = incidentCodec;
  public getStepType(): string { return "AwaitLocation"; }
  public waitFor(_context: Context, _input: IncidentInput): Wait { return Wait.until(geoOutcomes.forOne()); }
  public execute(context: Context, input: IncidentInput): StepDecision {
    const [outcome] = geoOutcomes.results(context);
    if (outcome?.ok && outcome.location) {
      location.set(context, outcome.location);
      status.set(context, "LOCATED");
      return withCancelingSteps(
        goTo(new StepRef("FindStations"), { incidentNumber: input.incidentNumber, location: outcome.location } as Located),
        new StepRef("LookupAtlasGeo"), new StepRef("LookupBeaconMaps"), new StepRef("LookupCompassLocate"), new StepRef("GaveUpOnProvider"),
      );
    }
    const given = [...(geoGivenUp.get(context) ?? [])];
    if (outcome) given.push(outcome.provider);
    geoGivenUp.set(context, given);
    if (given.length >= GEO_PROVIDERS.length) {
      status.set(context, "LOCATION_FAILED");
      return forceFail("no geocoding provider could locate the address");
    }
    return goTo(new StepRef("AwaitLocation"), input);
  }
}

const locatedCodec = json<Located>("Located");
// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Asks the station directory for the five nearest stations and requests a crew from each."
class FindStations implements Step<Located> {
  public readonly inputCodec = locatedCodec;
  public getStepType(): string { return "FindStations"; }
  public getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 }; }
  public async execute(context: AsyncContext, input: Located): Promise<StepDecision> {
    const { latitude, longitude } = input.location;
    const ids = await nearestStations(latitude, longitude, context.cancellationSignal);
    stations.set(context, ids);
    crewAnswers.set(context, []);
    crewFailures.set(context, []);
    status.set(context, "REQUESTING_CREWS");
    const base = { incidentNumber: input.incidentNumber, latitude, longitude };
    return goToMany(
      ...ids.map((stationId) => StepMovement.of(new StepRef("RequestCrew"), { ...base, stationId } as CrewRequestInput)),
      StepMovement.of(new StepRef("AwaitCrews"), { ...base, stationCount: ids.length } as AwaitCrewsInput),
    );
  }
}

const crewRequestCodec = json<CrewRequestInput>("CrewRequestInput");
// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Requests a crew from one station; cancelling it withdraws the request so the crew stays free."
class RequestCrew implements Step<CrewRequestInput> {
  public readonly inputCodec = crewRequestCodec;
  public getStepType(): string { return "RequestCrew"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 330_000,
      heartbeatTimeoutMs: 330_000,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 2_000, maximumIntervalMs: 30_000, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("StationNoCrew")),
    };
  }
  public async execute(context: AsyncContext, input: CrewRequestInput): Promise<StepDecision> {
    const crew = await requestCrew(input.stationId, input.incidentNumber, input.latitude, input.longitude, context.cancellationSignal);
    crewOutcomes.publish(context, { stationId: input.stationId, ok: true, crew });
    return deadEndDecision();
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Reports that a station's crew request failed technically."
class StationNoCrew implements Step<CrewRequestInput> {
  public readonly inputCodec = crewRequestCodec;
  public getStepType(): string { return "StationNoCrew"; }
  public execute(context: Context, input: CrewRequestInput): StepDecision {
    crewOutcomes.publish(context, { stationId: input.stationId, ok: false });
    return deadEndDecision();
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Collects crew answers; at the second answer it withdraws the other requests and dispatches both crews."
class AwaitCrews implements Step<AwaitCrewsInput> {
  public readonly inputCodec = json<AwaitCrewsInput>("AwaitCrewsInput");
  public getStepType(): string { return "AwaitCrews"; }
  public waitFor(_context: Context, _input: AwaitCrewsInput): Wait { return Wait.until(crewOutcomes.forOne()); }
  public execute(context: Context, input: AwaitCrewsInput): StepDecision {
    const [outcome] = crewOutcomes.results(context);
    const answers = [...(crewAnswers.get(context) ?? [])];
    const failures = [...(crewFailures.get(context) ?? [])];
    if (outcome?.ok && outcome.crew) answers.push(outcome.crew);
    else if (outcome) failures.push(outcome.stationId);
    crewAnswers.set(context, answers);
    crewFailures.set(context, failures);

    const allResolved = answers.length + failures.length >= input.stationCount;
    if (answers.length >= CREWS_NEEDED || (allResolved && answers.length > 0)) {
      const chosen = answers.slice(0, CREWS_NEEDED);
      selectedCrews.set(context, chosen);
      status.set(context, "DISPATCHING");
      const decision = goToMany(
        ...chosen.map((crew, i) => StepMovement.of(new StepRef("DispatchCrew"), {
          incidentNumber: input.incidentNumber, slot: i, crew, latitude: input.latitude, longitude: input.longitude,
        } as DispatchInput)),
        StepMovement.of(new StepRef("AwaitDispatch"), { expected: chosen.length } as AwaitDispatchInput),
      );
      // Withdraw every other crew request at once; later answers are ignored.
      return withCancelingSteps(decision, new StepRef("RequestCrew"), new StepRef("StationNoCrew"));
    }
    if (allResolved) {
      status.set(context, "NO_CREW");
      return forceFail("no station could provide a crew");
    }
    return goTo(new StepRef("AwaitCrews"), input);
  }
}

const dispatchInputCodec = json<DispatchInput>("DispatchInput");
// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Dispatches one crew with a reference derived from incident and crew, so repeats are dropped."
class DispatchCrew implements Step<DispatchInput> {
  public readonly inputCodec = dispatchInputCodec;
  public getStepType(): string { return "DispatchCrew"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 8, initialIntervalMs: 1_000, maximumIntervalMs: 20_000, totalDurationMs: 15 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("DispatchFailed")),
    };
  }
  public async execute(context: AsyncContext, input: DispatchInput): Promise<StepDecision> {
    // Same reference on every retry/attempt: the dispatch service drops repeats (also after a 504 timeout).
    const reference = `${input.incidentNumber}:${input.crew.crewId}`;
    const result = await dispatchCrew(reference, input.incidentNumber, input.crew.stationId, input.crew.crewId,
      input.latitude, input.longitude, context.cancellationSignal);
    dispatchSlots[input.slot].set(context, { ok: true, crew: input.crew, result });
    dispatchOutcomes.publish(context, { crewId: input.crew.crewId, ok: true });
    return deadEndDecision();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Records that a crew could not be dispatched after retries."
class DispatchFailed implements Step<DispatchInput> {
  public readonly inputCodec = dispatchInputCodec;
  public getStepType(): string { return "DispatchFailed"; }
  public execute(context: Context, input: DispatchInput): StepDecision {
    dispatchSlots[input.slot].set(context, { ok: false, crew: input.crew, error: context.recoveryError?.detail ?? "dispatch failed" });
    dispatchOutcomes.publish(context, { crewId: input.crew.crewId, ok: false });
    return deadEndDecision();
  }
}

// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Waits for every dispatch to be recorded and completes the incident."
class AwaitDispatch implements Step<AwaitDispatchInput> {
  public readonly inputCodec = json<AwaitDispatchInput>("AwaitDispatchInput");
  public getStepType(): string { return "AwaitDispatch"; }
  public waitFor(_context: Context, input: AwaitDispatchInput): Wait { return Wait.until(dispatchOutcomes.forN(input.expected)); }
  public execute(context: Context, input: AwaitDispatchInput): StepDecision {
    const outcomes = dispatchOutcomes.results(context);
    const okCount = outcomes.filter((o) => o.ok).length;
    status.set(context, okCount === input.expected ? "DISPATCHED" : okCount > 0 ? "PARTIALLY_DISPATCHED" : "DISPATCH_FAILED");
    return gracefulComplete(outcomes.filter((o) => o.ok).map((o) => o.crewId));
  }
}

function deadEndDecision(): StepDecision { return deadEnd(); }

// ---------- Flow ----------

export class IncidentFlow implements Flow<IncidentInput> {
  private readonly startLocating = new StartLocating();
  private readonly lookups = [
    new LookupStep("LookupAtlasGeo"), new LookupStep("LookupBeaconMaps"), new LookupStep("LookupCompassLocate"),
  ];
  private readonly gaveUp = new GaveUpOnProvider();
  private readonly awaitLocation = new AwaitLocation();
  private readonly findStations = new FindStations();
  private readonly requestCrew = new RequestCrew();
  private readonly stationNoCrew = new StationNoCrew();
  private readonly awaitCrews = new AwaitCrews();
  private readonly dispatchCrew = new DispatchCrew();
  private readonly dispatchFailed = new DispatchFailed();
  private readonly awaitDispatch = new AwaitDispatch();

  public getFlowType(): string { return "IncidentFlow"; }

  public getSteps(): StepList<IncidentInput> {
    return StepList.startStep(this.startLocating).otherSteps(
      ...this.lookups, this.gaveUp, this.awaitLocation, this.findStations, this.requestCrew, this.stationNoCrew,
      this.awaitCrews, this.dispatchCrew, this.dispatchFailed, this.awaitDispatch,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [status, incidentAttr, location, geoGivenUp, stations, crewAnswers, crewFailures, selectedCrews, dispatch1, dispatch2],
      channels: [geoOutcomes, crewOutcomes, dispatchOutcomes],
    };
  }
}
