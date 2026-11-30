import {
  Attribute, Channel, ExecuteFailure, Timer, Wait, StepList, StepRef, doubleCodec, booleanCodec, stringCodec,
  goTo, gracefulComplete, jsonCodec, rpc,
  type Context, type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision,
  type StepOptions, type RPCResult,
} from "@superdurable/dex";
import { parseLocalReminderTime } from "./schedule.js";

export const INTERVAL_MS = 3 * 24 * 3600_000;

export interface PrescriptionInput {
  readonly prescriptionId: string;
  readonly phoneNumber: string;
  /** Partner-entered text such as "2026-12-01 09:00 Europe/Berlin". */
  readonly firstReminder: string;
}
export const prescriptionCodec = jsonCodec<PrescriptionInput>({
  typeName: "PrescriptionInput",
  decode: (v) => {
    const c = v as Partial<PrescriptionInput>;
    if (typeof c.prescriptionId !== "string" || typeof c.phoneNumber !== "string" || typeof c.firstReminder !== "string") {
      throw new TypeError("invalid PrescriptionInput");
    }
    return { prescriptionId: c.prescriptionId, phoneNumber: c.phoneNumber, firstReminder: c.firstReminder };
  },
});
interface Occurrence { readonly occurrence: number }
const occurrenceCodec = jsonCodec<Occurrence>({
  typeName: "Occurrence",
  decode: (v) => ({ occurrence: Number((v as Occurrence).occurrence) }),
});

export type EndReason = "refilled" | "stop";

// Durable state, readable by pharmacists through the controller.
export const endReason = new Attribute("end-reason", stringCodec); // "" while active
export const sentCount = new Attribute("sent-count", doubleCodec);
export const skippedCount = new Attribute("skipped-count", doubleCodec);
export const timeUnreadable = new Attribute("time-unreadable", booleanCodec);
export const enteredTime = new Attribute("entered-time", stringCodec);
export const nextDueMs = new Attribute("next-due-ms", doubleCodec);
export const lastMessageId = new Attribute("last-message-id", stringCodec);
export const phoneNumberAttr = new Attribute("phone-number", stringCodec);
const stopSignal = new Channel("stop-signal", stringCodec);

export interface SmsSender {
  send(args: { reference: string; phoneNumber: string; text: string; tag: string; signal: AbortSignal }): Promise<
    { ok: true; messageId: string } | { ok: false; permanent: boolean; detail: string }
  >;
}

// dex:group group-id:setup group-label:"Setup"
// dex:explanation text:"Reads the pharmacy-entered time and schedules the first reminder, or sends it right away if unreadable."
class ScheduleFirstReminder implements Step<PrescriptionInput> {
  public readonly inputCodec = prescriptionCodec;
  public getStepType(): string { return "ScheduleFirstReminder"; }
  public execute(context: Context, input: PrescriptionInput): StepDecision {
    const parsed = parseLocalReminderTime(input.firstReminder);
    const now = Date.now();
    endReason.set(context, "");
    sentCount.set(context, 0);
    skippedCount.set(context, 0);
    enteredTime.set(context, input.firstReminder);
    phoneNumberAttr.set(context, input.phoneNumber);
    timeUnreadable.set(context, parsed === undefined);
    // Unreadable or already-past times: first reminder goes out right away.
    nextDueMs.set(context, parsed === undefined ? now : Math.max(parsed, now));
    return goTo(AwaitReminder, { occurrence: 0 });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Waits for the due time or a stop request; under the end-reason lock decides to send or finish."
class AwaitReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public getStepType(): string { return "AwaitReminder"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [endReason.lock()] }; }
  public waitFor(context: Context, _o: Occurrence): Wait {
    const wait = Math.max(0, nextDueMs.get(context) - Date.now());
    return Wait.anyOf(Timer.byDuration(Math.ceil(wait / 1000) * 1000, "next-reminder"), stopSignal.forOne());
  }
  public execute(context: Context, o: Occurrence): StepDecision {
    // Decide under the lock the RPCs share; no external call here.
    const reason = endReason.get(context);
    if (reason) return gracefulComplete(reason);
    if (context.hasTimerFired()) return goTo(SendReminder, o);
    return goTo(AwaitReminder, o);
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Sends one reminder SMS keyed by prescription and occurrence, then schedules the next."
class SendReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public constructor(private readonly sms: SmsSender) {}
  public getStepType(): string { return "SendReminder"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { initialIntervalMs: 1000, maximumIntervalMs: 60_000, totalDurationMs: 12 * 3600_000 },
      executeFailure: ExecuteFailure.proceedTo(SkipReminder),
    };
  }
  public async execute(context: AsyncContext, o: Occurrence): Promise<StepDecision> {
    const due = nextDueMs.get(context);
    const r = await this.sms.send({
      reference: `${context.flowId}:reminder:${o.occurrence}`, // same on every retry: gateway drops repeats
      phoneNumber: phoneNumberAttr.get(context) ?? "",
      text: `Reminder: it is time to refill your prescription ${context.flowId}. Reply STOP to stop reminders.`,
      tag: `${context.flowId}#${o.occurrence}`,
      signal: context.cancellationSignal,
    });
    if (!r.ok) {
      if (r.permanent) return goTo(SkipReminder, o);
      throw new Error(r.detail); // retried with the same reference
    }
    sentCount.set(context, sentCount.get(context) + 1);
    lastMessageId.set(context, r.messageId);
    nextDueMs.set(context, Math.max(due + INTERVAL_MS, Date.now()));
    return goTo(AwaitReminder, { occurrence: o.occurrence + 1 });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Counts a reminder the gateway could not deliver and continues with the next one."
class SkipReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public getStepType(): string { return "SkipReminder"; }
  public execute(context: Context, o: Occurrence): StepDecision {
    skippedCount.set(context, skippedCount.get(context) + 1);
    nextDueMs.set(context, Math.max(nextDueMs.get(context) + INTERVAL_MS, Date.now()));
    return goTo(AwaitReminder, { occurrence: o.occurrence + 1 });
  }
}

export class PrescriptionReminderFlow implements Flow<PrescriptionInput> {
  private readonly scheduleFirst = new ScheduleFirstReminder();
  private readonly awaitReminder = new AwaitReminder();
  private readonly sendReminder: SendReminder;
  private readonly skipReminder = new SkipReminder();
  public constructor(sms: SmsSender) { this.sendReminder = new SendReminder(sms); }

  public getFlowType(): string { return "PrescriptionReminderFlow"; }
  public getSteps(): StepList<PrescriptionInput> {
    return StepList.startStep(this.scheduleFirst).otherSteps(this.awaitReminder, this.sendReminder, this.skipReminder);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [endReason, sentCount, skippedCount, timeUnreadable, enteredTime, nextDueMs, lastMessageId, phoneNumberAttr],
      channels: [stopSignal],
    };
  }

  /** Ends reminders for good. The first reason wins; returns the reason that is recorded. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [endReason.lock()] })
  public endReminders(context: Context, reason: string): RPCResult<string> {
    const existing = endReason.get(context);
    if (existing) return { output: existing };
    endReason.set(context, reason);
    stopSignal.publish(context, reason);
    return { output: reason };
  }
}
