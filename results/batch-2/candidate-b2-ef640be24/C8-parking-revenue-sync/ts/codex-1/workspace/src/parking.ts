import { Attribute, Channel, ChannelMap, ExecuteFailure, StepList, StepMovement, Timer, Wait, deadEnd, forceFail, goTo, goToMany, gracefulComplete, jsonCodec, rpc, stringCodec, voidCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

interface Input { exports: number }
interface Export { number: number }
interface State { total: number; issued: number; done: number; failures: Record<string,string>; pending: number[] }
const state = new Attribute('agreement', jsonCodec<State>());
const commands = new Channel('schedule-commands', stringCodec);
const decisions = new ChannelMap('export-decisions', stringCodec);
const codec = jsonCodec<Export>();
const interval = 6 * 60 * 60 * 1000;

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Initialize the agreement."
class Start implements Step<Input> {
  inputCodec = jsonCodec<Input>();
  getStepType() { return 'ParkingStart'; }
  execute(c: Context, input: Input): StepDecision {
    if (!Number.isSafeInteger(input.exports) || input.exports < 1) return forceFail('exports must be a positive integer');
    state.set(c, {total: input.exports, issued: 0, done: 0, failures: {}, pending: []});
    return goTo(Schedule, {number: 1});
  }
}
// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next scheduled or operator requested export."
class Schedule implements Step<Export> {
  inputCodec = codec;
  getStepType() { return 'ParkingSchedule'; }
  getStepOptions() { return {executeLockAttributes: [state.lock()]}; }
  waitFor(): Wait { return Wait.anyOf(Timer.byDuration(interval, 'next-export'), commands.forOne()); }
  execute(c: Context, e: Export): StepDecision {
    const s = state.get(c)!;
    const skip = commands.results(c)[0] === 'skip';
    s.issued = e.number;
    if (skip) s.done++;
    state.set(c, s);
    const next = e.number < s.total;
    if (skip && s.done === s.total) return gracefulComplete();
    if (skip) return goTo(Schedule, {number:e.number + 1});
    if (next) return goToMany(StepMovement.of(Book, e), StepMovement.of(Schedule, {number:e.number + 1}));
    return goTo(Book, e);
  }
}
// Fixed service results; replace with a snapshot-based meter source and idempotent ledger.
async function sumTakings(_exportNumber: number): Promise<number> { return 10000; }
async function bookLedger(_reference: string, _amountCents: number): Promise<void> { return; }
// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Book an export using its stable ledger reference."
class Book implements Step<Export> {
  inputCodec = codec;
  getStepType() { return 'ParkingBook'; }
  getStepOptions() { return {executeMethodTimeoutMs: 2 * 60 * 60 * 1000, executeRetry: {maximumAttempts: 3}, executeFailure: ExecuteFailure.proceedTo(Failed)}; }
  async execute(c: Context, e: Export): Promise<StepDecision> {
    const amount = await sumTakings(e.number);
    await bookLedger(`${c.flowId}:export:${e.number}`, amount);
    return goTo(Done, e);
  }
}
// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record a booking failure for the operator."
class Failed implements Step<Export> {
  inputCodec = codec;
  getStepType() { return 'ParkingFailed'; }
  getStepOptions() { return {executeLockAttributes: [state.lock()]}; }
  execute(c: Context, e: Export): StepDecision {
    const s = state.get(c)!;
    s.failures[String(e.number)] = c.recoveryError?.detail ?? 'Booking failed';
    state.set(c, s);
    return goTo(Resolve, e);
  }
}
// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the decision for this particular export."
class Resolve implements Step<Export> {
  inputCodec = codec;
  getStepType() { return 'ParkingResolve'; }
  getStepOptions() { return {executeLockAttributes: [state.lock()]}; }
  waitFor(_c: Context, e: Export): Wait { return Wait.until(decisions.forOne(String(e.number))); }
  execute(c: Context, e: Export): StepDecision {
    const s = state.get(c)!;
    delete s.failures[String(e.number)];
    s.pending = s.pending.filter(n => n !== e.number);
    state.set(c, s);
    if (decisions.results(c, String(e.number))[0] === 'retry') return goTo(Book, e);
    return goTo(Done, e);
  }
}
// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count each resolved export and close after all are resolved."
class Done implements Step<Export> {
  inputCodec = codec;
  getStepType() { return 'ParkingDone'; }
  getStepOptions() { return {executeLockAttributes: [state.lock()]}; }
  execute(c: Context): StepDecision {
    const s = state.get(c)!;
    s.done++;
    state.set(c,s);
    if (s.done === s.total) return gracefulComplete();
    return deadEnd();
  }
}
export class ParkingFlow implements Flow<Input> {
  private start = new Start();
  private schedule = new Schedule();
  private book = new Book();
  private failed = new Failed();
  private resolve = new Resolve();
  private done = new Done();
  getFlowType() { return 'ParkingFlow'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(this.schedule,this.book,this.failed,this.resolve,this.done); }
  getPersistenceSchema(): PersistenceSchema { return {attributes:[state], channels:[commands, decisions]}; }
  @rpc({inputCodec:stringCodec, lockAttributes:[state.lock()]})
  public requestSchedule(c: Context, action: string): void {
    const s = state.get(c)!;
    if (!['now','skip'].includes(action) || s.issued >= s.total) throw new Error('invalid or late schedule action');
    commands.publish(c,action);
  }
  @rpc({lockAttributes:[state.lock()]})
  public decideExport(c: Context, input: {number:number; action:'retry'|'skip'}): void {
    const s = state.get(c)!;
    if (!s.failures[String(input.number)] || s.pending.includes(input.number) || !['retry','skip'].includes(input.action)) throw new Error('export is not awaiting a decision');
    s.pending.push(input.number); state.set(c,s); decisions.publish(c,String(input.number),input.action);
  }
  @rpc() public getState(c: Context) { return {output:state.get(c)}; }
}
export const parkingFlow = new ParkingFlow();
export { state };
