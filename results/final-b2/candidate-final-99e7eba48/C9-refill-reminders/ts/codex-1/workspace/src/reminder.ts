import { Attribute, Channel, Timer, Wait, StepList, goTo, gracefulComplete, declareRPCMethod, jsonCodec, type Context, type AsyncContext, type Flow, type Step, type StepDecision, type StepOptions, type PersistenceSchema, type RPCResult } from '@superdurable/dex';
import { DateTime } from 'luxon';

export interface Prescription { prescriptionId: string; phone: string; chosenTime: string }
export interface ReminderState { status: 'active' | 'refilled' | 'stopped'; sent: number; unreadable: boolean; chosenTime: string }
const state = new Attribute('reminder-state', jsonCodec<ReminderState>());
const stopEvents = new Channel('stop-events', jsonCodec<string>());
const interval = 3 * 24 * 60 * 60 * 1000;

// Fixed-result stand-in. A real gateway must durably deduplicate reference across retries.
async function sendSms(_phone: string, _reference: string, _signal: AbortSignal): Promise<void> { return; }

function parseTime(text: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) ([A-Za-z_+-]+(?:\/[A-Za-z0-9_+.-]+)+)$/.exec(text);
  if (!match) return undefined;
  const parsed = DateTime.fromFormat(match[1], 'yyyy-MM-dd HH:mm', { zone: match[2], setZone: true });
  if (!parsed.isValid || parsed.toFormat('yyyy-MM-dd HH:mm') !== match[1] || parsed.getPossibleOffsets().length !== 1) return undefined;
  return parsed.toMillis();
}

interface WaitInput { prescription: Prescription; delay: number }
// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Record the chosen time and schedule the first reminder."
class ScheduleReminder implements Step<Prescription> {
  getStepType() { return 'ScheduleReminder'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()] }; }
  execute(ctx: Context, prescription: Prescription): StepDecision {
    const existing = state.get(ctx);
    const timestamp = parseTime(prescription.chosenTime);
    if (existing && existing.status !== 'active') {
      state.set(ctx, { ...existing, unreadable: timestamp === undefined, chosenTime: prescription.chosenTime });
      return gracefulComplete(existing.status);
    }
    state.set(ctx, { status: 'active', sent: 0, unreadable: timestamp === undefined, chosenTime: prescription.chosenTime });
    return goTo(AwaitReminder, { prescription, delay: timestamp === undefined ? 0 : Math.max(0, timestamp - ctx.flowStartedAt.getTime()) });
  }
}
// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait for the reminder deadline or a refill or STOP, then send once."
class AwaitReminder implements Step<WaitInput> {
  getStepType() { return 'AwaitReminder'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [state.lock()], executeMethodTimeoutMs: 10000, heartbeatTimeoutMs: 10000, executeRetry: { maximumAttempts: 5, totalDurationMs: 60000 } }; }
  waitFor(_ctx: Context, input: WaitInput): Wait { return Wait.anyOf(stopEvents.forOne(), Timer.byDuration(input.delay)); }
  async execute(ctx: AsyncContext, input: WaitInput): Promise<StepDecision> {
    const current = state.get(ctx);
    if (!current || current.status !== 'active') return gracefulComplete(current?.status ?? 'stopped');
    if (!ctx.hasTimerFired()) return goTo(AwaitReminder, input);
    await sendSms(input.prescription.phone, `${ctx.flowId}:reminder:${current.sent + 1}`, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(8000)]));
    state.set(ctx, { ...current, sent: current.sent + 1 });
    return goTo(AwaitReminder, { prescription: input.prescription, delay: interval });
  }
}
export class PrescriptionReminderFlow implements Flow<Prescription> {
  private readonly schedule = new ScheduleReminder();
  private readonly awaitReminder = new AwaitReminder();
  getFlowType() { return 'PrescriptionReminderFlow'; }
  getSteps() { return StepList.startStep(this.schedule).otherSteps(this.awaitReminder); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state], channels: [stopEvents] }; }
  endReminders(ctx: Context, reason: 'refilled' | 'stopped'): RPCResult<ReminderState> {
    if (reason !== 'refilled' && reason !== 'stopped') throw new TypeError('Invalid end reason');
    const current = state.get(ctx);
    const next: ReminderState = current ? { ...current, status: current.status === 'active' ? reason : current.status } : { status: reason, sent: 0, unreadable: false, chosenTime: '' };
    state.set(ctx, next);
    stopEvents.publish(ctx, reason);
    return { output: next };
  }
  getReminderState(ctx: Context): RPCResult<ReminderState | undefined> { return { output: state.get(ctx) }; }
}
declareRPCMethod(PrescriptionReminderFlow, 'endReminders', { lockAttributes: [state.lock()] });
declareRPCMethod(PrescriptionReminderFlow, 'getReminderState', {});
