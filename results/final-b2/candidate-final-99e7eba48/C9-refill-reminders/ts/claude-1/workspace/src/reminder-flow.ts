import {
  Attribute, AsyncContext, Channel, Context, ExecuteFailure, Flow, PersistenceSchema, RPCResult, Step,
  StepDecision, StepList, StepOptions, Timer, Wait, doubleCodec, gracefulComplete, goTo, jsonCodec, rpc,
  stringCodec, voidCodec,
} from "@superdurable/dex";
import { parseLocalDateTime } from "./local-time.js";
import type { SmsGateway } from "./services.js";

export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60_000;
const SMS_CALL_TIMEOUT_MS = 20_000;

export type EndReason = "REFILLED" | "STOP";

/** Business facts supplied when the prescription is filled. */
export interface ReminderRequest {
  readonly prescriptionId: string;
  readonly patientPhone: string;
  /** Local date and time as entered, e.g. "2026-12-01 09:00 Europe/Berlin". */
  readonly firstReminderAt: string;
}

export const reminderRequestCodec = jsonCodec<ReminderRequest>({
  typeName: "ReminderRequest",
  decode: (value) => {
    const c = value as Partial<ReminderRequest>;
    if (typeof c.prescriptionId !== "string" || typeof c.patientPhone !== "string" || typeof c.firstReminderAt !== "string") {
      throw new TypeError("invalid ReminderRequest");
    }
    return { prescriptionId: c.prescriptionId, patientPhone: c.patientPhone, firstReminderAt: c.firstReminderAt };
  },
});

/** Which reminder (1-based) and how long to wait for it from now. */
interface ReminderSlot {
  readonly sequence: number;
  readonly delayMs: number;
}
const reminderSlotCodec = jsonCodec<ReminderSlot>({
  typeName: "ReminderSlot",
  decode: (value) => {
    const c = value as Partial<ReminderSlot>;
    if (typeof c.sequence !== "number" || typeof c.delayMs !== "number") throw new TypeError("invalid ReminderSlot");
    return { sequence: c.sequence, delayMs: c.delayMs };
  },
});

export interface EndResult {
  /** True when this call ended the reminders; false when they had already ended. */
  readonly endedNow: boolean;
  readonly endedBy: EndReason;
}
const endResultCodec = jsonCodec<EndResult>({
  typeName: "EndResult",
  decode: (value) => value as EndResult,
});

const request = new Attribute("reminder-request", reminderRequestCodec);
/** "scheduled" | "unreadable-time-sent-immediately" */
const scheduleStatus = new Attribute("schedule-status", stringCodec);
const scheduleNote = new Attribute("schedule-note", stringCodec);
const firstReminderAtUtc = new Attribute("first-reminder-at-utc", stringCodec);
const remindersSent = new Attribute("reminders-sent", doubleCodec);
const remindersFailed = new Attribute("reminders-failed", doubleCodec);
const lastFailure = new Attribute("last-failure", stringCodec);
/** Empty until the reminders end; then REFILLED or STOP. First writer wins. */
const endedBy = new Attribute("ended-by", stringCodec);
const endSignal = new Channel("end-signal", stringCodec);

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Read the pharmacy's local time, or fall back to sending right away when it is unreadable."
class ScheduleFirstReminder implements Step<ReminderRequest> {
  public readonly inputCodec = reminderRequestCodec;
  public getStepType(): string {
    return "ScheduleFirstReminder";
  }
  public execute(context: Context, input: ReminderRequest): StepDecision {
    request.set(context, input);
    remindersSent.set(context, 0);
    remindersFailed.set(context, 0);
    const utcMs = parseLocalDateTime(input.firstReminderAt);
    if (utcMs === undefined) {
      scheduleStatus.set(context, "UNREADABLE_TIME_SENT_IMMEDIATELY");
      scheduleNote.set(context, `Chosen time could not be read: "${input.firstReminderAt}"`);
      return goTo(AwaitReminder, { sequence: 1, delayMs: 0 });
    }
    scheduleStatus.set(context, "SCHEDULED");
    firstReminderAtUtc.set(context, new Date(utcMs).toISOString());
    // The Timer starts when the wait is applied, right after the Flow starts; a past time fires at once.
    const delayMs = Math.max(0, utcMs - context.flowStartedAt.getTime());
    return goTo(AwaitReminder, { sequence: 1, delayMs });
  }
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next reminder time or for the refill/STOP signal, whichever comes first."
class AwaitReminder implements Step<ReminderSlot> {
  public readonly inputCodec = reminderSlotCodec;
  public getStepType(): string {
    return "AwaitReminder";
  }
  public waitFor(_context: Context, slot: ReminderSlot): Wait {
    return Wait.anyOf(Timer.byDuration(slot.delayMs, "next-reminder"), endSignal.forOne());
  }
  public execute(context: Context, slot: ReminderSlot): StepDecision {
    // A ready Timer outranks the Channel, so SendReminder re-checks the end under a lock.
    if (context.hasTimerFired()) {
      return goTo(SendReminder, slot);
    }
    return goTo(FinishReminders, undefined);
  }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Send one reminder text under a stable reference, unless the reminders have ended."
class SendReminder implements Step<ReminderSlot> {
  public readonly inputCodec = reminderSlotCodec;
  public constructor(private readonly sms: SmsGateway) {}
  public getStepType(): string {
    return "SendReminder";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SMS_CALL_TIMEOUT_MS + 10_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 5 * (SMS_CALL_TIMEOUT_MS + 10_000) + 5 * 60_000 },
      // Held while sending, so an end request cannot be accepted between the check and the send.
      executeLockAttributes: [endedBy.lock()],
      executeFailure: ExecuteFailure.proceedTo(SkipFailedReminder),
    };
  }
  public async execute(context: AsyncContext, slot: ReminderSlot): Promise<StepDecision> {
    if ((endedBy.get(context) ?? "") !== "") {
      return goTo(FinishReminders, undefined);
    }
    const req = request.get(context)!;
    // Same reference on every retry of this reminder; the gateway drops repeats.
    await this.sms.send(
      {
        reference: `${context.flowId}:reminder:${slot.sequence}`,
        toPhone: req.patientPhone,
        body: `Reminder: it is time to refill your prescription ${req.prescriptionId}. Reply STOP to stop reminders.`,
      },
      AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(SMS_CALL_TIMEOUT_MS)]),
    );
    remindersSent.set(context, (remindersSent.get(context) ?? 0) + 1);
    return goTo(AwaitReminder, { sequence: slot.sequence + 1, delayMs: REMINDER_INTERVAL_MS });
  }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Record that a reminder could not be sent after all retries and keep the 3-day schedule."
class SkipFailedReminder implements Step<ReminderSlot> {
  public readonly inputCodec = reminderSlotCodec;
  public getStepType(): string {
    return "SkipFailedReminder";
  }
  public execute(context: Context, slot: ReminderSlot): StepDecision {
    remindersFailed.set(context, (remindersFailed.get(context) ?? 0) + 1);
    lastFailure.set(context, `reminder ${slot.sequence}: ${context.recoveryError?.detail ?? "unknown"}`);
    return goTo(AwaitReminder, { sequence: slot.sequence + 1, delayMs: REMINDER_INTERVAL_MS });
  }
}

// dex:group group-id:end group-label:"End"
// dex:explanation text:"Close the prescription's reminders; the end reason is already recorded."
class FinishReminders implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string {
    return "FinishReminders";
  }
  public execute(context: Context): StepDecision {
    return gracefulComplete(endedBy.get(context) ?? "");
  }
}

export class PrescriptionReminderFlow implements Flow<ReminderRequest> {
  private readonly scheduleFirstReminder = new ScheduleFirstReminder();
  private readonly awaitReminder = new AwaitReminder();
  private readonly sendReminder: SendReminder;
  private readonly skipFailedReminder = new SkipFailedReminder();
  private readonly finishReminders = new FinishReminders();

  public constructor(sms: SmsGateway) {
    this.sendReminder = new SendReminder(sms);
  }

  public getFlowType(): string {
    return "PrescriptionReminderFlow";
  }

  public getSteps(): StepList<ReminderRequest> {
    return StepList.startStep(this.scheduleFirstReminder).otherSteps(
      this.awaitReminder, this.sendReminder, this.skipFailedReminder, this.finishReminders,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        request, scheduleStatus, scheduleNote, firstReminderAtUtc, remindersSent, remindersFailed, lastFailure, endedBy,
      ],
      channels: [endSignal],
    };
  }

  @rpc({ outputCodec: endResultCodec, lockAttributes: [endedBy.lock()] })
  public recordPrescriptionRefilled(context: Context): RPCResult<EndResult> {
    return { output: this.endReminders(context, "REFILLED") };
  }

  @rpc({ outputCodec: endResultCodec, lockAttributes: [endedBy.lock()] })
  public recordPatientStopReply(context: Context): RPCResult<EndResult> {
    return { output: this.endReminders(context, "STOP") };
  }

  private endReminders(context: Context, reason: EndReason): EndResult {
    const existing = (endedBy.get(context) ?? "") as EndReason | "";
    if (existing !== "") {
      return { endedNow: false, endedBy: existing };
    }
    endedBy.set(context, reason);
    endSignal.publish(context, reason);
    return { endedNow: true, endedBy: reason };
  }
}

export const reminderAttributes = {
  scheduleStatus, scheduleNote, firstReminderAtUtc, remindersSent, remindersFailed, lastFailure, endedBy,
};
