import { Attribute, Channel, Context, Flow, PersistenceSchema, Step, StepDecision, StepList, StepOptions, Timer, Wait, declareRPCMethod, goTo, gracefulComplete, jsonCodec, stringCodec, voidCodec } from '@superdurable/dex';
import { DateTime } from 'luxon';

export interface Prescription { prescriptionId: string; phone: string; firstReminder: string }
type EndReason = 'refilled' | 'stop';
export interface ReminderState { prescriptionId: string; phone: string; firstReminder: string; unreadableTime: boolean; sentCount: number; endReason: EndReason | null }
export const state = new Attribute('reminder-state', jsonCodec<ReminderState>());
export const ending = new Attribute('ending', stringCodec);
const endEvents = new Channel('end-events', stringCodec);
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

// Return undefined for malformed, nonexistent, or ambiguous local times.
export function parseLocalTime(text: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([A-Za-z_]+(?:\/[A-Za-z0-9_+\-]+)+)$/.exec(text);
  if (!match) return undefined;
  const dt = DateTime.fromFormat(`${match[1]} ${match[2]}`, 'yyyy-MM-dd HH:mm', { zone: match[3], setZone: true });
  if (!dt.isValid || dt.toFormat('yyyy-MM-dd HH:mm') !== `${match[1]} ${match[2]}` || dt.getPossibleOffsets().length !== 1) return undefined;
  return dt.toMillis();
}

// Replace this stub with a gateway that durably deduplicates references.
export async function sendSms(_phone: string, _reference: string, _signal: AbortSignal): Promise<void> { return; }

// dex:group group-id:setup group-label:"Set up"
// dex:explanation text:"Record the prescription and interpret its requested time."
class Initialize implements Step<Prescription> {
  getStepType() { return 'Initialize'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [ending.lock()] }; }
  execute(ctx: Context, input: Prescription): StepDecision {
    const previousEnd = ending.get(ctx) as EndReason | undefined;
    const when = parseLocalTime(input.firstReminder);
    state.set(ctx, { ...input, unreadableTime: when === undefined, sentCount: 0, endReason: previousEnd ?? null });
    if (previousEnd) return gracefulComplete(previousEnd);
    return goTo(WaitReminder, { delay: when === undefined ? 0 : Math.max(0, when - ctx.flowStartedAt.getTime()) });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Wait for the reminder deadline or an ending event."
class WaitReminder implements Step<{delay: number}> {
  getStepType() { return 'WaitReminder'; }
  waitFor(_ctx: Context, input: {delay: number}): Wait { return Wait.anyOf(endEvents.forOne(), Timer.byDuration(input.delay, 'reminder')); }
  execute(ctx: Context): StepDecision {
    if (!ctx.hasTimerFired()) return gracefulComplete('ended');
    return goTo(SendReminder, undefined);
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Send one deduplicated reminder and schedule the next."
class SendReminder implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return 'SendReminder'; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [ending.lock()], executeMethodTimeoutMs: 30_000, executeRetry: { totalDurationMs: 86_400_000 } }; }
  async execute(ctx: Context): Promise<StepDecision> {
    const current = state.get(ctx);
    if (!current) throw new Error('Reminder state missing');
    const ended = ending.get(ctx);
    if (ended) return gracefulComplete(ended);
    const reference = `${ctx.flowId}:reminder:${current.sentCount + 1}`;
    await sendSms(current.phone, reference, AbortSignal.any([ctx.cancellationSignal, AbortSignal.timeout(10_000)]));
    state.set(ctx, { ...current, sentCount: current.sentCount + 1 });
    return goTo(WaitReminder, { delay: THREE_DAYS });
  }
}

export class PrescriptionReminderFlow implements Flow<Prescription> {
  private readonly initialize = new Initialize();
  private readonly waitReminder = new WaitReminder();
  private readonly sendReminder = new SendReminder();
  getFlowType() { return 'PrescriptionReminderFlow'; }
  getSteps(): StepList<Prescription> { return StepList.startStep(this.initialize).otherSteps(this.waitReminder, this.sendReminder); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [state, ending], channels: [endEvents] }; }
  endReminders(ctx: Context, reason: EndReason): void {
    if (reason !== 'refilled' && reason !== 'stop') throw new TypeError('Invalid ending reason');
    const current = state.get(ctx);
    if (ending.get(ctx)) return;
    ending.set(ctx, reason);
    if (current) state.set(ctx, { ...current, endReason: reason });
    endEvents.publish(ctx, reason);
  }
}
declareRPCMethod(PrescriptionReminderFlow, 'endReminders', { inputCodec: stringCodec, lockAttributes: [ending.lock()] });
