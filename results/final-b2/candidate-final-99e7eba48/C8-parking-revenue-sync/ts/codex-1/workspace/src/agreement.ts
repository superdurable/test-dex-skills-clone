import { Attribute, Channel, ChannelMap, ExecuteFailure, StepList, StepMovement, Timer, Wait, deadEnd, doubleCodec, goTo, goToMany, gracefulComplete, forceFail, jsonCodec, rpc, stringCodec, voidCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision } from '@superdurable/dex';

export interface StartAgreement { exportCount: number }
type Status = 'booking' | 'failed' | 'decision-queued' | 'booked' | 'skipped';
interface ExportRecord { number: number; status: Status; amountCents: number; reason?: string }
export interface AgreementState { total: number; scheduled: number; done: number; lastCaptured: number; pendingRequest: boolean; exports: ExportRecord[] }
interface Work { number: number; amountCents: number }
const state = new Attribute('agreement', jsonCodec<AgreementState>());
const requests = new Channel('next-export', stringCodec);
const decisions = new ChannelMap('failed-export-decisions', stringCodec);
const workCodec = jsonCodec<Work>();
const HOURS_6 = 6 * 60 * 60 * 1000;

// These fixed-result functions stand in for the meter and ledger systems. The
// ledger must deduplicate by reference in a real integration.
function meterTakings(firstSlot: number, lastSlot: number): number { return (lastSlot - firstSlot + 1) * 100; }
async function bookLedger(reference: string, _amountCents: number, _signal: AbortSignal): Promise<void> {
  const failed = (process.env.FIXED_LEDGER_FAILURES ?? '').split(',');
  if (failed.includes(reference.split(':').at(-1)!)) throw new Error('Fixed ledger rejection');
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Create the agreement and arm its first six-hour wait."
class EstablishAgreement implements Step<StartAgreement> {
  getStepType() { return 'EstablishAgreement'; }
  execute(c: Context, input: StartAgreement): StepDecision {
    if (!Number.isSafeInteger(input.exportCount) || input.exportCount < 1 || input.exportCount > 10000) return forceFail('exportCount must be between 1 and 10000');
    state.set(c, { total: input.exportCount, scheduled: 0, done: 0, lastCaptured: 0, pendingRequest: false, exports: [] });
    return goTo(AwaitNextExport, undefined);
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Race the next timer with an operator request and start the next wait alongside booking."
class AwaitNextExport implements Step<void> {
  inputCodec = voidCodec;
  getStepType() { return 'AwaitNextExport'; }
  getStepOptions() { return { executeLockAttributes: [state.lock()] }; }
  waitFor(): Wait { return Wait.anyOf(Timer.byDuration(HOURS_6, 'next-export-timer'), requests.forOne()); }
  execute(c: Context): StepDecision {
    const s = state.get(c)!;
    const number = ++s.scheduled;
    const request = requests.results(c)[0];
    if (request !== undefined) s.pendingRequest = false;
    const skip = request === 'skip';
    const amountCents = skip ? 0 : meterTakings(s.lastCaptured + 1, number);
    if (!skip) s.lastCaptured = number;
    s.exports.push({ number, status: skip ? 'skipped' : 'booking', amountCents });
    if (skip) s.done++;
    state.set(c, s);
    if (s.scheduled === s.total) {
      if (s.done === s.total) return gracefulComplete(s);
      if (skip) return deadEnd();
      return goTo(BookExport, { number, amountCents });
    }
    if (skip) return goTo(AwaitNextExport, undefined);
    return goToMany(StepMovement.of(BookExport, { number, amountCents }), StepMovement.of(AwaitNextExport, undefined));
  }
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Book one export with a stable idempotency reference and at most three attempts."
class BookExport implements Step<Work> {
  inputCodec = workCodec;
  getStepType() { return 'BookExport'; }
  getStepOptions() { return { executeMethodTimeoutMs: 2 * 60 * 60 * 1000, heartbeatTimeoutMs: 2 * 60 * 60 * 1000, executeRetry: { maximumAttempts: 3, totalDurationMs: 7 * 60 * 60 * 1000 }, executeFailure: ExecuteFailure.proceedTo(RecordFailure) }; }
  async execute(c: Context, work: Work): Promise<StepDecision> {
    await bookLedger(`${c.flowId}:export:${work.number}`, work.amountCents, c.cancellationSignal);
    return goTo(RecordBooking, work);
  }
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Record the booked export and finish when all exports are resolved."
class RecordBooking implements Step<Work> {
  inputCodec = workCodec;
  getStepType() { return 'RecordBooking'; }
  getStepOptions() { return { executeLockAttributes: [state.lock()] }; }
  execute(c: Context, work: Work): StepDecision {
    const s = state.get(c)!; const e = s.exports[work.number - 1]!;
    e.status = 'booked'; delete e.reason; s.done++; state.set(c, s);
    if (s.done === s.total) return gracefulComplete(s);
    return deadEnd();
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Record the exhausted booking failure for an operator."
class RecordFailure implements Step<Work> {
  inputCodec = workCodec;
  getStepType() { return 'RecordFailure'; }
  getStepOptions() { return { executeLockAttributes: [state.lock()] }; }
  execute(c: Context, work: Work): StepDecision {
    const s = state.get(c)!; const e = s.exports[work.number - 1]!;
    e.status = 'failed'; e.reason = c.recoveryError?.detail || 'Booking failed after three attempts'; state.set(c, s);
    return goTo(AwaitFailureDecision, work);
  }
}

// dex:group group-id:recovery group-label:"Operator recovery"
// dex:explanation text:"Wait for the decision addressed to this specific failed export."
class AwaitFailureDecision implements Step<Work> {
  inputCodec = workCodec;
  getStepType() { return 'AwaitFailureDecision'; }
  getStepOptions() { return { executeLockAttributes: [state.lock()] }; }
  waitFor(_c: Context, work: Work): Wait { return Wait.until(decisions.forOne(String(work.number))); }
  execute(c: Context, work: Work): StepDecision {
    const s = state.get(c)!; const e = s.exports[work.number - 1]!;
    if (decisions.results(c, String(work.number))[0] === 'retry') { e.status = 'booking'; state.set(c, s); return goTo(BookExport, work); }
    e.status = 'skipped'; s.done++; state.set(c, s);
    if (s.done === s.total) return gracefulComplete(s);
    return deadEnd();
  }
}

export class ParkingAgreement implements Flow<StartAgreement> {
  private readonly establish = new EstablishAgreement();
  private readonly schedule = new AwaitNextExport();
  private readonly book = new BookExport();
  private readonly booked = new RecordBooking();
  private readonly failed = new RecordFailure();
  private readonly decision = new AwaitFailureDecision();
  getFlowType() { return 'ParkingAgreement'; }
  getSteps() { return StepList.startStep(this.establish).otherSteps(this.schedule, this.book, this.booked, this.failed, this.decision); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [requests, decisions] }; }
  @rpc({ inputCodec: stringCodec, lockAttributes: [state.lock()] })
  requestNextExport(c: Context, action: string): void {
    const s = state.get(c); if (!s || s.scheduled >= s.total) throw new Error('No next export is available');
    if (action !== 'now' && action !== 'skip') throw new Error('Expected now or skip');
    if (s.pendingRequest) throw new Error('A next-export request is already pending');
    s.pendingRequest = true; state.set(c, s); requests.publish(c, action);
  }
  @rpc({ lockAttributes: [state.lock()] })
  decideFailedExport(c: Context, input: { number: number; action: 'retry' | 'skip' }): void {
    const s = state.get(c); const e = s?.exports[input.number - 1];
    if (!Number.isSafeInteger(input.number) || !e || e.status !== 'failed') throw new Error('Export is not awaiting a decision');
    if (input.action !== 'retry' && input.action !== 'skip') throw new Error('Expected retry or skip');
    e.status = 'decision-queued'; state.set(c, s!); decisions.publish(c, String(input.number), input.action);
  }
}
export { state as agreementState };
