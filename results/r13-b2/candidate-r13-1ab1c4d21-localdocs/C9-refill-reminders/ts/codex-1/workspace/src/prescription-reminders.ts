import {
  Attribute, Channel, StepList, Timer, Wait, goTo, gracefulComplete,
  jsonCodec, rpc, stringCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { parseFirstReminder, REMINDER_INTERVAL_MS } from "./schedule.js";
import type { SmsGateway } from "./sms.js";

export interface Fill {
  phoneNumber: string;
  firstReminderAt: string;
}

export type StopReason = "refilled" | "stop";

interface Schedule {
  firstReminderTimeUnreadable: boolean;
  nextAttemptAtMs: number;
  remindersSent: number;
  deliveryUnconfirmed: boolean;
}

const fillCodec = jsonCodec<Fill>({
  typeName: "Fill",
  decode(value) {
    if (typeof value !== "object" || value === null ||
        !("phoneNumber" in value) || typeof value.phoneNumber !== "string" ||
        !("firstReminderAt" in value) || typeof value.firstReminderAt !== "string") {
      throw new TypeError("Invalid fill");
    }
    return { phoneNumber: value.phoneNumber, firstReminderAt: value.firstReminderAt };
  },
});

export const schedule = new Attribute("reminder-schedule", jsonCodec<Schedule>());
export const stopReason = new Attribute("reminder-stop-reason", stringCodec);
const stopSignal = new Channel("reminder-stop-signal", stringCodec);
const DELIVERY_RETRY_MS = 60_000;

// dex:group group-id:setup group-label:"Set up reminders"
// dex:explanation text:"Resolve the selected local time and schedule an immediate reminder if the time is unreadable."
class InitializeReminders implements Step<Fill> {
  readonly inputCodec = fillCodec;

  getStepType(): string {
    return "InitializeReminders";
  }

  execute(context: Context, fill: Fill): StepDecision {
    const chosenTime = parseFirstReminder(fill.firstReminderAt);
    schedule.set(context, {
      firstReminderTimeUnreadable: chosenTime === null,
      nextAttemptAtMs: Math.max(chosenTime ?? 0, Date.now()),
      remindersSent: 0,
      deliveryUnconfirmed: false,
    });
    return goTo(SendReminder, fill);
  }
}

// dex:group group-id:recurrence group-label:"Send reminders"
// dex:explanation text:"Wait for the deadline or a stop, send the current reminder if still active, and schedule the next attempt."
class SendReminder implements Step<Fill> {
  readonly inputCodec = fillCodec;

  constructor(private readonly sms: SmsGateway) {}

  getStepType(): string {
    return "SendReminder";
  }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [stopReason.lock()],
      executeMethodTimeoutMs: 12_000,
      executeDurability: "sync",
    };
  }

  waitFor(context: Context): Wait {
    const remainingMs = schedule.get(context).nextAttemptAtMs - Date.now();
    // Dex represents timer durations as whole seconds. Round up to avoid early sends.
    const delayMs = Math.max(0, Math.ceil(remainingMs / 1_000) * 1_000);
    return Wait.anyOf(Timer.byDuration(delayMs, "reminder-due"), stopSignal.forOne());
  }

  async execute(context: Context, fill: Fill): Promise<StepDecision> {
    const endedBy = stopReason.get(context);
    const current = schedule.get(context);
    if (endedBy) return gracefulComplete({ endedBy, remindersSent: current.remindersSent });
    if (!context.hasTimerFired()) return goTo(SendReminder, fill);

    const ordinal = current.remindersSent + 1;
    const reference = `${context.flowId}:${ordinal}`;
    const confirmed = await this.sms.send(reference, fill.phoneNumber, context.cancellationSignal);
    schedule.set(context, {
      ...current,
      remindersSent: confirmed ? ordinal : current.remindersSent,
      nextAttemptAtMs: Date.now() + (confirmed ? REMINDER_INTERVAL_MS : DELIVERY_RETRY_MS),
      deliveryUnconfirmed: !confirmed,
    });
    return goTo(SendReminder, fill);
  }
}

export class PrescriptionReminders implements Flow<Fill> {
  private readonly initialize = new InitializeReminders();
  private readonly send: SendReminder;

  constructor(sms: SmsGateway) {
    this.send = new SendReminder(sms);
  }

  getFlowType(): string {
    return "PrescriptionReminders";
  }

  getSteps(): StepList<Fill> {
    return StepList.startStep(this.initialize).otherSteps(this.send);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [schedule, stopReason], channels: [stopSignal] };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [stopReason.lock()] })
  endReminders(context: Context, reason: string): RPCResult<string> {
    if (reason !== "refilled" && reason !== "stop") throw new TypeError("Invalid stop reason");
    const existing = stopReason.get(context);
    if (existing) return { output: existing };

    stopReason.set(context, reason);
    stopSignal.publish(context, reason);
    return { output: reason };
  }
}
