import {
  Attribute, Channel, StepList, StepRef, Timer, Wait, doubleCodec, booleanCodec, stringCodec, jsonCodec,
  gracefulComplete, goTo, rpc,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { parseLocalDateTime } from "./localtime.js";
import type { SmsSender } from "./sms.js";

/** Long waits are split into hops (a single Timer this long is rejected by the SDK/server for ~25+ days). */
const MAX_TIMER_MS = 7 * 24 * 60 * 60 * 1000;
export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

export interface PrescriptionInput {
  readonly prescriptionId: string;
  readonly phoneNumber: string;
  /** Text as entered by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin". */
  readonly firstReminderAt: string;
}

export type EndReason = "refilled" | "stop-reply";
export interface EndState {
  readonly reason: EndReason;
  readonly endedAt: string;
}

const inputCodec = jsonCodec<PrescriptionInput>({
  typeName: "PrescriptionInput",
  decode: (v) => {
    const c = v as Partial<PrescriptionInput>;
    if (typeof c.prescriptionId !== "string" || typeof c.phoneNumber !== "string" || typeof c.firstReminderAt !== "string") {
      throw new TypeError("invalid PrescriptionInput");
    }
    return { prescriptionId: c.prescriptionId, phoneNumber: c.phoneNumber, firstReminderAt: c.firstReminderAt };
  },
});
interface Occurrence { readonly n: number }
const occurrenceCodec = jsonCodec<Occurrence>({
  typeName: "Occurrence",
  decode: (v) => {
    const c = v as Partial<Occurrence>;
    if (typeof c.n !== "number") throw new TypeError("invalid Occurrence");
    return { n: c.n };
  },
});
const endStateCodec = jsonCodec<EndState>({
  typeName: "EndState",
  decode: (v) => {
    const c = v as Partial<EndState>;
    if ((c.reason !== "refilled" && c.reason !== "stop-reply") || typeof c.endedAt !== "string") throw new TypeError("invalid EndState");
    return { reason: c.reason, endedAt: c.endedAt };
  },
});

// Reminder state read by pharmacists.
export const endState = new Attribute("end-state", endStateCodec);
export const sentCount = new Attribute("sent-count", doubleCodec);
export const lastSentAt = new Attribute("last-sent-at", stringCodec);
export const lastMessageId = new Attribute("last-message-id", stringCodec);
export const nextReminderAt = new Attribute("next-reminder-at", stringCodec);
export const timeUnreadable = new Attribute("time-unreadable", booleanCodec);
export const enteredTime = new Attribute("entered-first-reminder-time", stringCodec);
export const anchorMs = new Attribute("schedule-anchor-ms", doubleCodec);
export const phone = new Attribute("phone-number", stringCodec);
const stopSignal = new Channel("end-signal", stringCodec);

export function reminderReference(prescriptionId: string, occurrence: number): string {
  return `rx-${prescriptionId}-reminder-${occurrence}`;
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Reads the pharmacy's chosen time; an unreadable time means the first reminder is due now."
class ScheduleFirstReminder implements Step<PrescriptionInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "ScheduleFirstReminder"; }
  public execute(context: Context, input: PrescriptionInput): StepDecision {
    const parsed = parseLocalDateTime(input.firstReminderAt);
    const anchor = parsed ?? context.flowStartedAt.getTime();
    enteredTime.set(context, input.firstReminderAt);
    timeUnreadable.set(context, parsed === undefined);
    anchorMs.set(context, anchor);
    phone.set(context, input.phoneNumber);
    sentCount.set(context, 0);
    nextReminderAt.set(context, new Date(anchor).toISOString());
    return goTo(AwaitReminder, { n: 0 });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Waits for the reminder time or an end signal, then decides under the end lock whether to send."
class AwaitReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public getStepType(): string { return "AwaitReminder"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [endState.lock()] };
  }
  public waitFor(context: Context, occ: Occurrence): Wait {
    const due = anchorMs.get(context) + occ.n * REMINDER_INTERVAL_MS;
    // Timer durations are whole seconds; round up so the timer never fires early.
    const wanted = Math.ceil(Math.max(0, due - Date.now()) / 1000) * 1000;
    const delayMs = Math.min(MAX_TIMER_MS, wanted);
    context.setStepExecutionLocal("hop", wanted > MAX_TIMER_MS, booleanCodec);
    return Wait.anyOf(Timer.byDuration(delayMs, "reminder-due"), stopSignal.forOne());
  }
  public execute(context: Context, occ: Occurrence): StepDecision {
    const ended = endState.get(context);
    if (ended !== undefined) {
      nextReminderAt.delete(context);
      return gracefulComplete(ended.reason);
    }
    if (context.getStepExecutionLocal("hop", booleanCodec) === true) return goTo(AwaitReminder, occ); // intermediate hop of a long wait
    return goTo(SendReminder, occ);
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Sends one text message keyed by prescription and reminder number, then schedules the next."
class SendReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public constructor(private readonly sms: SmsSender, private readonly clientProvider: () => Client) {}
  public getStepType(): string { return "SendReminder"; }
  public getStepOptions(): StepOptions {
    // Gateway calls are short; keep trying (same reference) until it accepts.
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 90_000 };
  }
  public async execute(context: AsyncContext, occ: Occurrence): Promise<StepDecision> {
    // Latest committed state: if the patient ended reminders meanwhile (or before a retry), send nothing new.
    const [latestEnd] = await this.clientProvider().getAttributes(context.flowId, endState);
    if (latestEnd !== undefined) return goTo(AwaitReminder, occ);

    const phoneNumber = phone.get(context);
    const messageId = await this.sms.send({
      reference: reminderReference(context.flowId, occ.n),
      phoneNumber,
      text: "Reminder: it is time to refill your prescription. Reply STOP to stop these reminders.",
      tag: `${context.flowId}#${occ.n}`,
      signal: context.cancellationSignal,
    });
    const now = Date.now();
    sentCount.set(context, sentCount.get(context) + 1);
    lastSentAt.set(context, new Date(now).toISOString());
    lastMessageId.set(context, messageId);

    // Fixed 3-day cadence from the first reminder; slots missed during an outage are skipped, not sent in a burst.
    const anchor = anchorMs.get(context);
    let next = occ.n + 1;
    if (anchor + next * REMINDER_INTERVAL_MS <= now) next = Math.floor((now - anchor) / REMINDER_INTERVAL_MS) + 1;
    nextReminderAt.set(context, new Date(anchor + next * REMINDER_INTERVAL_MS).toISOString());
    return goTo(AwaitReminder, { n: next });
  }
}

export class PrescriptionReminderFlow implements Flow<PrescriptionInput> {
  private readonly schedule = new ScheduleFirstReminder();
  private readonly await = new AwaitReminder();
  private readonly send: SendReminder;

  public constructor(sms: SmsSender, clientProvider: () => Client) {
    this.send = new SendReminder(sms, clientProvider);
  }
  public getFlowType(): string { return "PrescriptionReminderFlow"; }
  public getSteps(): StepList<PrescriptionInput> {
    return StepList.startStep(this.schedule).otherSteps(this.await, this.send);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [endState, sentCount, lastSentAt, lastMessageId, nextReminderAt, timeUnreadable, enteredTime, anchorMs, phone],
      channels: [stopSignal],
    };
  }

  private end(context: Context, reason: EndReason): RPCResult<EndState> {
    const existing = endState.get(context);
    if (existing !== undefined) return { output: existing }; // first ending wins
    const value: EndState = { reason, endedAt: new Date().toISOString() };
    endState.set(context, value);
    stopSignal.publish(context, reason); // wakes the waiting Step
    return { output: value };
  }

  @rpc({ outputCodec: endStateCodec, lockAttributes: [endState.lock()] })
  public markRefilled(context: Context): RPCResult<EndState> { return this.end(context, "refilled"); }

  @rpc({ outputCodec: endStateCodec, lockAttributes: [endState.lock()] })
  public recordStopReply(context: Context): RPCResult<EndState> { return this.end(context, "stop-reply"); }
}
