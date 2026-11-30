import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, StepRef, Wait,
  deadEnd, forceFail, gracefulComplete, goToMany, jsonCodec, stringCodec, withCancelingSteps,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  GEOCODE_PROVIDERS,
  type CrewAnswer, type DispatchServices, type GeoLocation, type GeocodeProvider,
} from "./services.js";

const STATIONS_TO_ASK = 5;
const CREWS_NEEDED = 2;
// Providers and stations answer within seconds to minutes.
const GEOCODE_CALL_TIMEOUT_MS = 10 * 60_000;
const CREW_CALL_TIMEOUT_MS = 10 * 60_000;

export interface Incident {
  readonly incidentNumber: string;
  readonly address: string;
}
interface LookupInput extends Incident { readonly provider: GeocodeProvider }
interface LocationFix { readonly provider: GeocodeProvider; readonly location: GeoLocation }
interface CrewRequestInput { readonly incidentNumber: string; readonly stationId: string }
interface AwaitCrewsInput { readonly incidentNumber: string; readonly stationIds: readonly string[] }
interface DispatchInput { readonly incidentNumber: string; readonly crews: readonly CrewAnswer[] }
interface WithdrawInput { readonly incidentNumber: string; readonly stationIds: readonly string[]; readonly keep: readonly string[] }
export interface DispatchedCrew extends CrewAnswer { readonly reference: string }

// What dispatchers see.
export const incidentStatus = new Attribute("incident-status", stringCodec);
export const usedLocation = new Attribute("used-location", jsonCodec<GeoLocation>());
export const locationProvider = new Attribute("location-provider", stringCodec);
export const dispatchedCrews = new Attribute("dispatched-crews", jsonCodec<DispatchedCrew[]>());
// Supporting state.
export const askedStations = new Attribute("asked-stations", jsonCodec<string[]>());
export const withdrawnStations = new Attribute("withdrawn-stations", jsonCodec<string[]>());
export const givenUpProviders = new Attribute("given-up-providers", jsonCodec<string[]>());
export const alerts = new Attribute("alerts", jsonCodec<string[]>());

const locations = new Channel("locations", jsonCodec<LocationFix>());
const crewAnswers = new Channel("crew-answers", jsonCodec<CrewAnswer>());


// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Start the address lookups at every geocoding provider and wait for the first location."
class StartIncident implements Step<Incident> {
  public readonly inputCodec = jsonCodec<Incident>();
  public getStepType(): string { return "StartIncident"; }
  public execute(context: Context, incident: Incident): StepDecision {
    incidentStatus.set(context, "locating");
    return goToMany(
      StepMovement.of(new StepRef("GeocodeLookup-alpha"), { ...incident, provider: "alpha" }),
      StepMovement.of(new StepRef("GeocodeLookup-bravo"), { ...incident, provider: "bravo" }),
      StepMovement.of(new StepRef("GeocodeLookup-charlie"), { ...incident, provider: "charlie" }),
      StepMovement.of(AwaitLocation, incident),
    );
  }
}

async function runLookup(services: DispatchServices, provider: GeocodeProvider, context: AsyncContext, input: LookupInput): Promise<void> {
  // The signal aborts the open provider request when another provider has won.
  const location = await services.geocode(provider, input.address, context.cancellationSignal);
  locations.publish(context, { provider, location });
}

// One Step class per provider, each with its own Step type.
// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Ask geocoding provider alpha for the address and publish the answer; the request is billed until it ends."
class GeocodeLookupAlpha implements Step<LookupInput> {
  public readonly inputCodec = jsonCodec<LookupInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "GeocodeLookup-alpha"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: GEOCODE_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(GiveUpProvider),
    };
  }
  public async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    await runLookup(this.services, "alpha", context, input);
    return deadEnd();
  }
}

// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Ask geocoding provider bravo for the address and publish the answer; the request is billed until it ends."
class GeocodeLookupBravo implements Step<LookupInput> {
  public readonly inputCodec = jsonCodec<LookupInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "GeocodeLookup-bravo"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: GEOCODE_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(GiveUpProvider),
    };
  }
  public async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    await runLookup(this.services, "bravo", context, input);
    return deadEnd();
  }
}

// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Ask geocoding provider charlie for the address and publish the answer; the request is billed until it ends."
class GeocodeLookupCharlie implements Step<LookupInput> {
  public readonly inputCodec = jsonCodec<LookupInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "GeocodeLookup-charlie"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: GEOCODE_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(GiveUpProvider),
    };
  }
  public async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    await runLookup(this.services, "charlie", context, input);
    return deadEnd();
  }
}

// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Record that a provider keeps failing and fail the incident when no provider is left."
class GiveUpProvider implements Step<LookupInput> {
  public readonly inputCodec = jsonCodec<LookupInput>();
  public getStepType(): string { return "GiveUpProvider"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [givenUpProviders.lock()] }; }
  public execute(context: Context, input: LookupInput): StepDecision {
    const given = [...(givenUpProviders.get(context) ?? []), input.provider];
    givenUpProviders.set(context, given);
    if (given.length >= GEOCODE_PROVIDERS.length) {
      incidentStatus.set(context, "location-failed");
      return forceFail("no geocoding provider could locate the address");
    }
    return deadEnd();
  }
}

// dex:group group-id:locate group-label:"Locate the caller"
// dex:explanation text:"Use the first location returned, end the other lookups, and ask the five nearest stations for a crew."
class AwaitLocation implements Step<Incident> {
  public readonly inputCodec = jsonCodec<Incident>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "AwaitLocation"; }
  public waitFor(_context: Context, _incident: Incident) { return Wait.until(locations.forOne()); }
  public execute(context: Context, incident: Incident): StepDecision {
    const [first] = locations.results(context);
    usedLocation.set(context, first.location);
    locationProvider.set(context, first.provider);
    const stationIds = this.services.nearestStations(first.location, STATIONS_TO_ASK);
    askedStations.set(context, [...stationIds]);
    incidentStatus.set(context, "requesting-crews");
    return withCancelingSteps(
      goToMany(
        ...stationIds.map((stationId) => StepMovement.of(RequestCrew, { incidentNumber: incident.incidentNumber, stationId })),
        StepMovement.of(AwaitCrews, { incidentNumber: incident.incidentNumber, stationIds }),
      ),
      new StepRef("GeocodeLookup-alpha"),
      new StepRef("GeocodeLookup-bravo"),
      new StepRef("GeocodeLookup-charlie"),
    );
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Ask one station's rostering system for a crew and publish its answer."
class RequestCrew implements Step<CrewRequestInput> {
  public readonly inputCodec = jsonCodec<CrewRequestInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "RequestCrew"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: CREW_CALL_TIMEOUT_MS,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(RecordStationUnreachable),
    };
  }
  public async execute(context: AsyncContext, input: CrewRequestInput): Promise<StepDecision> {
    const answer = await this.services.requestCrew(input.stationId, `${context.flowId}:${input.stationId}`, context.cancellationSignal);
    crewAnswers.publish(context, answer);
    return deadEnd();
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Alert the dispatchers that a station could not be asked."
class RecordStationUnreachable implements Step<CrewRequestInput> {
  public readonly inputCodec = jsonCodec<CrewRequestInput>();
  public getStepType(): string { return "RecordStationUnreachable"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [alerts.lock()] }; }
  public execute(context: Context, input: CrewRequestInput): StepDecision {
    alerts.set(context, [...(alerts.get(context) ?? []), `station ${input.stationId} unreachable`]);
    return deadEnd();
  }
}

// dex:group group-id:crews group-label:"Request crews"
// dex:explanation text:"Take the first two crew answers, end the remaining requests, then dispatch and release."
class AwaitCrews implements Step<AwaitCrewsInput> {
  public readonly inputCodec = jsonCodec<AwaitCrewsInput>();
  public getStepType(): string { return "AwaitCrews"; }
  public waitFor(_context: Context, _input: AwaitCrewsInput) { return Wait.until(crewAnswers.forN(CREWS_NEEDED)); }
  public execute(context: Context, input: AwaitCrewsInput): StepDecision {
    const crews = crewAnswers.results(context);
    incidentStatus.set(context, "dispatching");
    // Answers that arrive after this are never consumed.
    return withCancelingSteps(
      goToMany(
        StepMovement.of(DispatchCrews, { incidentNumber: input.incidentNumber, crews }),
        StepMovement.of(WithdrawOtherRequests, {
          incidentNumber: input.incidentNumber,
          stationIds: input.stationIds,
          keep: crews.map((crew) => crew.stationId),
        }),
      ),
      RequestCrew,
    );
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch both crews with a stable reference so a repeat after a timeout is dropped."
class DispatchCrews implements Step<DispatchInput> {
  public readonly inputCodec = jsonCodec<DispatchInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "DispatchCrews"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordDispatchFailure),
    };
  }
  public async execute(context: Context, input: DispatchInput): Promise<StepDecision> {
    // The reference is stable across retries, so a repeat can never dispatch a crew twice.
    const results = await Promise.all(input.crews.map(async (crew): Promise<DispatchedCrew> => {
      const reference = `${context.flowId}:dispatch:${crew.stationId}`;
      await this.services.dispatchCrew(reference, crew);
      return { ...crew, reference };
    }));
    dispatchedCrews.set(context, results);
    incidentStatus.set(context, "dispatched");
    return gracefulComplete(results.map((crew) => crew.crewId));
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Mark the incident as needing manual dispatch after the dispatch service kept failing."
class RecordDispatchFailure implements Step<DispatchInput> {
  public readonly inputCodec = jsonCodec<DispatchInput>();
  public getStepType(): string { return "RecordDispatchFailure"; }
  public execute(context: Context, _input: DispatchInput): StepDecision {
    incidentStatus.set(context, "dispatch-failed");
    return forceFail("dispatch service kept failing");
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Withdraw the crew requests of the stations that were not chosen so their crews stay free."
class WithdrawOtherRequests implements Step<WithdrawInput> {
  public readonly inputCodec = jsonCodec<WithdrawInput>();
  public constructor(private readonly services: DispatchServices) {}
  public getStepType(): string { return "WithdrawOtherRequests"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordWithdrawFailure),
    };
  }
  public async execute(context: Context, input: WithdrawInput): Promise<StepDecision> {
    const others = input.stationIds.filter((stationId) => !input.keep.includes(stationId));
    await Promise.all(others.map((stationId) => this.services.withdrawCrewRequest(stationId, `${context.flowId}:${stationId}`)));
    withdrawnStations.set(context, others);
    return gracefulComplete(others);
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Alert the dispatchers that some crew requests could not be withdrawn."
class RecordWithdrawFailure implements Step<WithdrawInput> {
  public readonly inputCodec = jsonCodec<WithdrawInput>();
  public getStepType(): string { return "RecordWithdrawFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [alerts.lock()] }; }
  public execute(context: Context, input: WithdrawInput): StepDecision {
    alerts.set(context, [...(alerts.get(context) ?? []), `withdrawal failed for ${input.stationIds.filter((s) => !input.keep.includes(s)).join(",")}`]);
    return gracefulComplete("withdraw-failed");
  }
}

export class AmbulanceDispatchFlow implements Flow<Incident> {
  private readonly startIncident = new StartIncident();
  private readonly lookupAlpha: GeocodeLookupAlpha;
  private readonly lookupBravo: GeocodeLookupBravo;
  private readonly lookupCharlie: GeocodeLookupCharlie;
  private readonly giveUpProvider = new GiveUpProvider();
  private readonly awaitLocation: AwaitLocation;
  private readonly requestCrew: RequestCrew;
  private readonly recordStationUnreachable = new RecordStationUnreachable();
  private readonly awaitCrews = new AwaitCrews();
  private readonly dispatchCrews: DispatchCrews;
  private readonly recordDispatchFailure = new RecordDispatchFailure();
  private readonly withdrawOtherRequests: WithdrawOtherRequests;
  private readonly recordWithdrawFailure = new RecordWithdrawFailure();

  public constructor(services: DispatchServices) {
    this.lookupAlpha = new GeocodeLookupAlpha(services);
    this.lookupBravo = new GeocodeLookupBravo(services);
    this.lookupCharlie = new GeocodeLookupCharlie(services);
    this.awaitLocation = new AwaitLocation(services);
    this.requestCrew = new RequestCrew(services);
    this.dispatchCrews = new DispatchCrews(services);
    this.withdrawOtherRequests = new WithdrawOtherRequests(services);
  }

  public getFlowType(): string { return "AmbulanceDispatchFlow"; }

  public getSteps(): StepList<Incident> {
    return StepList.startStep(this.startIncident).otherSteps(
      this.lookupAlpha, this.lookupBravo, this.lookupCharlie, this.giveUpProvider, this.awaitLocation, this.requestCrew, this.recordStationUnreachable,
      this.awaitCrews, this.dispatchCrews, this.recordDispatchFailure, this.withdrawOtherRequests, this.recordWithdrawFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [incidentStatus, usedLocation, locationProvider, dispatchedCrews, askedStations, withdrawnStations, givenUpProviders, alerts],
      channels: [locations, crewAnswers],
    };
  }
}
