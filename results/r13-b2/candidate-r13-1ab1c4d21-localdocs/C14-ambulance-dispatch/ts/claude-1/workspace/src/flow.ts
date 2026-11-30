import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, StepRef, Wait,
  deadEnd, forceFail, goTo, goToMany, gracefulComplete, jsonCodec, stringCodec, withCancelingSteps,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";

// ---------- types ----------
export interface Incident { readonly incidentNumber: string; readonly address: string }
export interface LookupInput extends Incident { readonly provider: string }
export interface Location {
  readonly provider: string; readonly latitude: number; readonly longitude: number; readonly formattedAddress: string;
}
export interface LocationMessage { readonly kind: "found" | "gaveup"; readonly provider: string; readonly location?: Location }
export interface LocatedInput extends Incident { readonly location: Location }
export interface CrewRequestInput extends LocatedInput { readonly stationId: string }
export interface CrewOffer { readonly stationId: string; readonly crewId: string; readonly arrivalEstimateMinutes: number }
export interface DispatchInput extends LocatedInput { readonly crews: readonly CrewOffer[] }
export interface DispatchedCrew extends CrewOffer { readonly dispatchNumber: string; readonly reference: string }

export const PROVIDERS = ["atlas-geo", "beacon-maps", "compass-locate"] as const;

const json = <T>() => jsonCodec<T>();
const incidentCodec = json<Incident>();
const lookupCodec = json<LookupInput>();
const locatedCodec = json<LocatedInput>();
const crewReqCodec = json<CrewRequestInput>();
const dispatchCodec = json<DispatchInput>();

// ---------- durable state ----------
export const statusAttr = new Attribute("incident-status", stringCodec);
export const locationAttr = new Attribute("incident-location", json<Location>());
export const providerAttr = new Attribute("location-provider", stringCodec);
export const failedProvidersAttr = new Attribute("failed-providers", json<string[]>());
export const offersAttr = new Attribute("crew-offers", json<CrewOffer[]>());
export const dispatchedAttr = new Attribute("dispatched-crews", json<DispatchedCrew[]>());
const locationMessages = new Channel("location-messages", json<LocationMessage>());
const crewAnswers = new Channel("crew-answers", json<CrewOffer>());

// ---------- services ----------
function baseUrl(): string {
  const u = process.env.DEX_TEST_SERVICES_URL;
  if (!u) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return u.replace(/\/$/, "");
}

async function call(method: "GET" | "POST", path: string, body: unknown, signal: AbortSignal, timeoutMs: number): Promise<any> {
  const res = await fetch(baseUrl() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Aborting closes the connection, which ends a lookup's billing or withdraws a crew request.
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return JSON.parse(text);
}

const MIN = 60_000;

// ---------- Steps ----------
class StartIncident implements Step<Incident> {
  public readonly inputCodec = incidentCodec;
  public getStepType() { return "StartIncident"; }
  public execute(context: Context, incident: Incident): StepDecision {
    statusAttr.set(context, "locating");
    return goToMany(
      ...PROVIDERS.map((provider) => StepMovement.of(new StepRef("LocateWithProvider"), { ...incident, provider })),
      StepMovement.of(new StepRef("AwaitLocation"), incident),
    );
  }
}

/** One lookup per provider. Cancellation aborts the HTTP request, ending the billed lookup. */
class LocateWithProvider implements Step<LookupInput> {
  public readonly inputCodec = lookupCodec;
  public getStepType() { return "LocateWithProvider"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 4 * MIN,
      heartbeatTimeoutMs: 5 * MIN,
      executeRetry: { maximumAttempts: 4, initialIntervalMs: 2000, backoffCoefficient: 2 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("ProviderGaveUp")),
    };
  }
  public async execute(context: AsyncContext, input: LookupInput): Promise<StepDecision> {
    const r = await call("POST", `/geocoding/${input.provider}/locate`,
      { address: input.address, incident_number: input.incidentNumber }, context.cancellationSignal, 3 * MIN + 30_000);
    locationMessages.publish(context, {
      kind: "found", provider: input.provider,
      location: { provider: r.provider ?? input.provider, latitude: r.latitude, longitude: r.longitude, formattedAddress: r.formatted_address },
    });
    return deadEnd();
  }
}

class ProviderGaveUp implements Step<LookupInput> {
  public readonly inputCodec = lookupCodec;
  public getStepType() { return "ProviderGaveUp"; }
  public execute(context: Context, input: LookupInput): StepDecision {
    locationMessages.publish(context, { kind: "gaveup", provider: input.provider });
    return deadEnd();
  }
}

/** Takes the first location; later ones are never read. Cancels the other lookups. */
class AwaitLocation implements Step<Incident> {
  public readonly inputCodec = incidentCodec;
  public getStepType() { return "AwaitLocation"; }
  public waitFor(_c: Context, _i: Incident): Wait { return Wait.until(locationMessages.forOne()); }
  public execute(context: Context, incident: Incident): StepDecision {
    const [msg] = locationMessages.results(context);
    if (msg?.kind === "found" && msg.location) {
      locationAttr.set(context, msg.location);
      providerAttr.set(context, msg.location.provider);
      statusAttr.set(context, "locating-stations");
      return withCancelingSteps(
        goTo(new StepRef("FindStations"), { ...incident, location: msg.location } as LocatedInput),
        new StepRef("LocateWithProvider"), new StepRef("ProviderGaveUp"),
      );
    }
    const failed = [...(failedProvidersAttr.get(context) ?? [])];
    if (msg) failed.push(msg.provider);
    failedProvidersAttr.set(context, failed);
    if (failed.length >= PROVIDERS.length) {
      statusAttr.set(context, "location-failed");
      return forceFail("all geocoding providers failed");
    }
    return goTo(new StepRef("AwaitLocation"), incident);
  }
}

class FindStations implements Step<LocatedInput> {
  public readonly inputCodec = locatedCodec;
  public getStepType() { return "FindStations"; }
  public async execute(context: AsyncContext, input: LocatedInput): Promise<StepDecision> {
    const { latitude, longitude } = input.location;
    const r = await call("GET", `/stations/nearest?latitude=${latitude}&longitude=${longitude}`, undefined, context.cancellationSignal, 30_000);
    const stations: string[] = r.stations.slice(0, 5).map((s: any) => s.station_id);
    statusAttr.set(context, "requesting-crews");
    return goToMany(
      ...stations.map((stationId) => StepMovement.of(new StepRef("RequestCrew"), { ...input, stationId } as CrewRequestInput)),
      StepMovement.of(new StepRef("AwaitCrews"), input),
    );
  }
}

/** Closing the connection (cancellation) withdraws the request so the crew stays free. */
class RequestCrew implements Step<CrewRequestInput> {
  public readonly inputCodec = crewReqCodec;
  public getStepType() { return "RequestCrew"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 6 * MIN, heartbeatTimeoutMs: 7 * MIN, executeRetry: { initialIntervalMs: 2000, maximumIntervalMs: 30_000 } };
  }
  public async execute(context: AsyncContext, input: CrewRequestInput): Promise<StepDecision> {
    const r = await call("POST", `/rostering/stations/${encodeURIComponent(input.stationId)}/crew-requests`,
      { incident_number: input.incidentNumber, latitude: input.location.latitude, longitude: input.location.longitude },
      context.cancellationSignal, 5 * MIN + 30_000);
    crewAnswers.publish(context, { stationId: r.station_id, crewId: r.crew_id, arrivalEstimateMinutes: r.arrival_estimate_minutes });
    return deadEnd();
  }
}

class AwaitCrews implements Step<LocatedInput> {
  public readonly inputCodec = locatedCodec;
  public getStepType() { return "AwaitCrews"; }
  public waitFor(_c: Context, _i: LocatedInput): Wait { return Wait.until(crewAnswers.forN(2)); }
  public execute(context: Context, input: LocatedInput): StepDecision {
    const crews = crewAnswers.results(context).slice(0, 2);
    offersAttr.set(context, crews);
    statusAttr.set(context, "dispatching");
    // Withdraw every other crew request at once; answers arriving later are ignored.
    return withCancelingSteps(goTo(new StepRef("DispatchCrews"), { ...input, crews } as DispatchInput), new StepRef("RequestCrew"));
  }
}

class DispatchCrews implements Step<DispatchInput> {
  public readonly inputCodec = dispatchCodec;
  public getStepType() { return "DispatchCrews"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: MIN, heartbeatTimeoutMs: 2 * MIN,
      executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 30_000, totalDurationMs: 30 * MIN },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("DispatchFailed")),
    };
  }
  public async execute(context: AsyncContext, input: DispatchInput): Promise<StepDecision> {
    // The reference is derived from business data, so every repeat of this call is dropped by the service.
    const results = await Promise.allSettled(input.crews.map(async (crew): Promise<DispatchedCrew> => {
      const reference = `dispatch-${input.incidentNumber}-${crew.crewId}`;
      const r = await call("POST", "/dispatch/crews", {
        reference, incident_number: input.incidentNumber, station_id: crew.stationId, crew_id: crew.crewId,
        latitude: input.location.latitude, longitude: input.location.longitude,
      }, context.cancellationSignal, 30_000);
      return { ...crew, dispatchNumber: r.dispatch_number, reference };
    }));
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (failed) throw failed.reason; // retried; same references make the repeat safe
    const dispatched = results.map((r) => (r as PromiseFulfilledResult<DispatchedCrew>).value);
    dispatchedAttr.set(context, dispatched);
    statusAttr.set(context, "dispatched");
    return gracefulComplete(dispatched);
  }
}

class DispatchFailed implements Step<DispatchInput> {
  public readonly inputCodec = dispatchCodec;
  public getStepType() { return "DispatchFailed"; }
  public execute(context: Context, _i: DispatchInput): StepDecision {
    statusAttr.set(context, "dispatch-failed");
    return forceFail("dispatch failed");
  }
}

export class IncidentDispatchFlow implements Flow<Incident> {
  public getFlowType() { return "IncidentDispatchFlow"; }
  public getSteps(): StepList<Incident> {
    return StepList.startStep(new StartIncident()).otherSteps(
      new LocateWithProvider(), new ProviderGaveUp(), new AwaitLocation(), new FindStations(),
      new RequestCrew(), new AwaitCrews(), new DispatchCrews(), new DispatchFailed(),
    );
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [statusAttr, locationAttr, providerAttr, failedProvidersAttr, offersAttr, dispatchedAttr],
      channels: [locationMessages, crewAnswers],
    };
  }
}
