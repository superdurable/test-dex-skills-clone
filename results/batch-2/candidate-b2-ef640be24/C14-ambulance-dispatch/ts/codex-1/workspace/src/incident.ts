import { Attribute, ExecuteFailure, Join, StepList, StepMovement, Wait, deadEnd, goTo, goToMany, gracefulComplete, jsonCodec, joinRoundCodec, stringCodec, withCancelingSiblingSteps, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { geocode, nearestStations, requestCrew, dispatchCrew, type Location, type Crew } from './services.js';

export interface Incident { incidentNumber: string; address: string }
interface Located { incident: Incident; provider: string; location: Location }
interface Lookup { incident: Incident; provider: string }
interface StationRequest { station: string; round: JoinRound }
interface DispatchInput { crew: Crew; round: JoinRound }
export const incident = new Attribute('incident', jsonCodec<Incident>());
export const location = new Attribute('location', jsonCodec<Location>());
export const provider = new Attribute('provider', stringCodec);
export const dispatched = new Attribute('dispatched', jsonCodec<Crew[]>());
export const status = new Attribute('status', stringCodec);
const stationResults = new Join('station-results', jsonCodec<Crew>());
const dispatchResults = new Join('dispatch-results', jsonCodec<Crew>());

// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Start the three geocoding requests."
class StartIncident implements Step<Incident> {
  getStepType() { return 'StartIncident'; }
  execute(ctx: Context, input: Incident): StepDecision {
    incident.set(ctx, input); status.set(ctx, 'locating');
    return goToMany(...['provider-a','provider-b','provider-c'].map(provider => StepMovement.of(LocateAddress, {incident: input, provider})));
  }
}
// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Use the first successful location and cancel the other lookups."
class LocateAddress implements Step<Lookup> {
  getStepType() { return 'LocateAddress'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 300000, executeRetry: { maximumAttempts: 3 }, executeFailure: ExecuteFailure.proceedTo(AbandonProvider) }; }
  async execute(ctx: Context, input: Lookup): Promise<StepDecision> {
    const found = await geocode(input.provider, input.incident.address, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(290000)]));
    return withCancelingSiblingSteps(goTo(FindStations, {incident: input.incident, provider: input.provider, location: found}), LocateAddress);
  }
}
// dex:group group-id:locate group-label:"Locate"
// dex:explanation text:"Stop retrying an exhausted provider without affecting other providers."
class AbandonProvider implements Step<Lookup> {
  getStepType() { return 'AbandonProvider'; }
  execute(): StepDecision { return deadEnd(); }
}
// dex:group group-id:stations group-label:"Find crews"
// dex:explanation text:"Record the location and ask the five nearest stations."
class FindStations implements Step<Located> {
  getStepType() { return 'FindStations'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 30000, executeRetry: {maximumAttempts: 3}}; }
  async execute(ctx: Context, input: Located): Promise<StepDecision> {
    const stations = await nearestStations(input.location, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(25000)]));
    if (stations.length !== 5 || new Set(stations).size !== 5) throw new Error('Expected five distinct nearest stations');
    location.set(ctx, input.location); provider.set(ctx, input.provider); status.set(ctx, 'requesting crews');
    return goToMany(...stationResults.fork(ctx, stations.map(station => (round: JoinRound) => StepMovement.of(RequestCrew, {station, round})), round => StepMovement.of(SelectCrews, round)));
  }
}
// dex:group group-id:stations group-label:"Find crews"
// dex:explanation text:"Wait for a station to supply its crew and arrival estimate."
class RequestCrew implements Step<StationRequest> {
  getStepType() { return 'RequestCrew'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 300000, executeRetry: {maximumAttempts: 5}}; }
  async execute(ctx: Context, input: StationRequest): Promise<StepDecision> {
    const crew = await requestCrew(input.station, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(290000)]));
    return stationResults.endBranch(ctx, input.round, crew);
  }
}
// dex:group group-id:stations group-label:"Find crews"
// dex:explanation text:"Select the first two responses and withdraw the other requests."
class SelectCrews implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return 'SelectCrews'; }
  waitFor(_ctx: Context, round: JoinRound): Wait { return Wait.until(stationResults.forBranches(round, 2)); }
  execute(ctx: Context, round: JoinRound): StepDecision {
    const crews = stationResults.branchResults(ctx, round).slice(0, 2);
    status.set(ctx, 'dispatching');
    return withCancelingSiblingSteps(goToMany(...dispatchResults.fork(ctx, crews.map(crew => (dispatchRound: JoinRound) => StepMovement.of(DispatchCrew, {crew, round: dispatchRound})), dispatchRound => StepMovement.of(FinishDispatch, dispatchRound))), RequestCrew);
  }
}
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Dispatch each selected crew with a stable deduplication reference."
class DispatchCrew implements Step<DispatchInput> {
  getStepType() { return 'DispatchCrew'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 30000, executeRetry: {maximumAttempts: 5}}; }
  async execute(ctx: Context, input: DispatchInput): Promise<StepDecision> {
    const crew = input.crew;
    await dispatchCrew(crew, `${ctx.flowId}:dispatch:${crew.station}`, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(25000)]));
    return dispatchResults.endBranch(ctx, input.round, crew);
  }
}
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Record both confirmed dispatches."
class FinishDispatch implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return 'FinishDispatch'; }
  waitFor(_ctx: Context, round: JoinRound): Wait { return Wait.until(dispatchResults.forAllBranches(round)); }
  execute(ctx: Context, round: JoinRound): StepDecision {
    const crews = [...dispatchResults.branchResults(ctx, round)];
    dispatched.set(ctx, crews); status.set(ctx, 'dispatched');
    return gracefulComplete(crews);
  }
}
export class IncidentFlow implements Flow<Incident> {
  private readonly start = new StartIncident(); private readonly locate = new LocateAddress();
  private readonly abandon = new AbandonProvider(); private readonly stations = new FindStations();
  private readonly request = new RequestCrew(); private readonly select = new SelectCrews(); private readonly dispatch = new DispatchCrew(); private readonly finish = new FinishDispatch();
  getFlowType() { return 'IncidentFlow'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(this.locate, this.abandon, this.stations, this.request, this.select, this.dispatch, this.finish); }
  getPersistenceSchema(): PersistenceSchema { return {attributes: [incident, location, provider, dispatched, status], channels: [stationResults, dispatchResults]}; }
}
