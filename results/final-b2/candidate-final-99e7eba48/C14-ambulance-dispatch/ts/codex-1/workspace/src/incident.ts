import { Attribute, Channel, ExecuteFailure, Join, StepList, StepMovement, Wait, goTo, goToMany, gracefulComplete, forceFail, jsonCodec, doubleCodec, joinRoundCodec, withCancelingSteps, withCancelingSiblingSteps, type AsyncContext, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { dispatchCrew, geocode, nearestStations, providers, requestCrew, type Crew, type Location } from './services.js';

export type Incident = { incidentNumber: string; address: string };
type GeocodeRequest = Incident & { provider: string };
type GeocodeResult = { provider: string; location?: Location };
type StationRequest = { station: string; round: JoinRound };
type DispatchInput = { crews: readonly Crew[] };
export type IncidentState = { incidentNumber: string; address: string; status: string; location?: Location; provider?: string; selected?: Crew[]; dispatched: Crew[]; error?: string };
export const incidentState = new Attribute('incident-state', jsonCodec<IncidentState>());
const geocoded = new Channel('geocoded', jsonCodec<GeocodeResult>());
const crews = new Join('crew-answers', jsonCodec<Crew>());

// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Start the three address lookups in parallel."
class LocateIncident implements Step<Incident> {
  getStepType() { return 'LocateIncident'; }
  execute(c: Context, input: Incident): StepDecision {
    incidentState.set(c, { ...input, status: 'locating', dispatched: [] });
    return goToMany(...providers.map(provider => StepMovement.of(LocateWithProvider, { ...input, provider })), StepMovement.of(ChooseLocation, 0));
  }
}
// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Ask one geocoding provider for the incident location."
class LocateWithProvider implements Step<GeocodeRequest> {
  getStepType() { return 'LocateWithProvider'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 300000, heartbeatTimeoutMs: 300000, executeRetry: { maximumAttempts: 3, totalDurationMs: 960000 }, executeFailure: ExecuteFailure.proceedTo(RecordGeocoderFailure) }; }
  async execute(c: AsyncContext, input: GeocodeRequest): Promise<StepDecision> {
    const location = await geocode(input.provider, input.address, c.cancellationSignal);
    geocoded.publish(c, { provider: input.provider, location });
    return gracefulComplete();
  }
}
// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Record a provider that exhausted its retries."
class RecordGeocoderFailure implements Step<GeocodeRequest> {
  getStepType() { return 'RecordGeocoderFailure'; }
  execute(c: Context, input: GeocodeRequest): StepDecision { geocoded.publish(c, { provider: input.provider }); return gracefulComplete(); }
}
// dex:group group-id:locate group-label:"Locate incident"
// dex:explanation text:"Choose the first successful location or report that all providers failed."
class ChooseLocation implements Step<number> {
  readonly inputCodec = doubleCodec;
  getStepType() { return 'ChooseLocation'; }
  waitFor(): Wait { return Wait.until(geocoded.forOne()); }
  execute(c: Context, failures: number): StepDecision {
    const [result] = geocoded.results(c);
    if (!result.location) {
      if (failures + 1 < providers.length) return goTo(ChooseLocation, failures + 1);
      incidentState.set(c, { ...incidentState.get(c)!, status: 'failed', error: 'All geocoders failed' });
      return forceFail('All geocoders failed');
    }
    incidentState.set(c, { ...incidentState.get(c)!, status: 'requesting crews', location: result.location, provider: result.provider });
    return withCancelingSteps(goTo(AskNearestStations, result.location), LocateWithProvider, RecordGeocoderFailure);
  }
}
// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Request crews from the five closest stations."
class AskNearestStations implements Step<Location> {
  getStepType() { return 'AskNearestStations'; }
  execute(c: Context, location: Location): StepDecision {
    return goToMany(...crews.fork(c, nearestStations(location).map(station => (round: JoinRound) => StepMovement.of(AskStation, { station, round })), round => StepMovement.of(ChooseCrews, round)));
  }
}
// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Wait for a station to provide its crew and arrival estimate."
class AskStation implements Step<StationRequest> {
  getStepType() { return 'AskStation'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 600000, heartbeatTimeoutMs: 600000, executeRetry: { maximumAttempts: 5, totalDurationMs: 3100000 } }; }
  async execute(c: AsyncContext, input: StationRequest): Promise<StepDecision> {
    const answer = await requestCrew(input.station, c.cancellationSignal);
    return crews.endBranch(c, input.round, answer);
  }
}
// dex:group group-id:crew group-label:"Find crews"
// dex:explanation text:"Select the first two answers and withdraw the other requests."
class ChooseCrews implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return 'ChooseCrews'; }
  waitFor(_c: Context, round: JoinRound): Wait { return Wait.until(crews.forBranches(round, 2)); }
  execute(c: Context, round: JoinRound): StepDecision {
    const selected = crews.branchResults(c, round);
    incidentState.set(c, { ...incidentState.get(c)!, status: 'dispatching', selected: [...selected] });
    return withCancelingSiblingSteps(goTo(DispatchCrews, { crews: selected }), AskStation);
  }
}
// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Dispatch each selected crew with a stable deduplication reference."
class DispatchCrews implements Step<DispatchInput> {
  getStepType() { return 'DispatchCrews'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 30000, heartbeatTimeoutMs: 30000, executeRetry: { maximumAttempts: 5, totalDurationMs: 180000 }, executeFailure: ExecuteFailure.proceedTo(RecordDispatchFailure) }; }
  async execute(c: AsyncContext, input: DispatchInput): Promise<StepDecision> {
    for (const crew of input.crews) await dispatchCrew(crew, JSON.stringify([c.flowId, crew.station]), c.cancellationSignal);
    incidentState.set(c, { ...incidentState.get(c)!, status: 'dispatched', dispatched: [...input.crews] });
    return gracefulComplete();
  }
}
// dex:group group-id:dispatch group-label:"Dispatch crews"
// dex:explanation text:"Record an uncertain dispatch outcome for operator reconciliation."
class RecordDispatchFailure implements Step<DispatchInput> {
  getStepType() { return 'RecordDispatchFailure'; }
  execute(c: Context, input: DispatchInput): StepDecision {
    incidentState.set(c, { ...incidentState.get(c)!, status: 'dispatch outcome unknown', error: `Reconcile selected crews: ${input.crews.map(x => x.crew).join(', ')}` });
    return forceFail('Dispatch outcome unknown; reconcile using stable references');
  }
}
export class IncidentFlow implements Flow<Incident> {
  private readonly locate = new LocateIncident(); private readonly provider = new LocateWithProvider(); private readonly failedProvider = new RecordGeocoderFailure(); private readonly chooseLocation = new ChooseLocation(); private readonly askStations = new AskNearestStations(); private readonly station = new AskStation(); private readonly chooseCrews = new ChooseCrews(); private readonly dispatch = new DispatchCrews(); private readonly failedDispatch = new RecordDispatchFailure();
  getFlowType() { return 'IncidentFlow'; }
  getSteps() { return StepList.startStep(this.locate).otherSteps(this.provider, this.failedProvider, this.chooseLocation, this.askStations, this.station, this.chooseCrews, this.dispatch, this.failedDispatch); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [incidentState], channels: [geocoded, crews] }; }
}
