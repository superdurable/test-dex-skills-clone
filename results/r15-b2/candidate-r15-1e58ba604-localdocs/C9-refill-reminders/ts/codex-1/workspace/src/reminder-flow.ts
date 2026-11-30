import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  Timer,
  Wait,
  deadEnd,
  declareRPCMethod,
  goTo,
  jsonCodec,
  stringCodec,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { SmsGateway } from "./sms-gateway.js";

export interface Fill {
  readonly phoneNumber: string;
  readonly firstReminder: string;
}

type StopReason = "refill" | "stop";

export interface Ending {
  readonly reason: StopReason;
  readonly stoppedAt: string;
}

interface ReminderProgress {
  readonly timeStatus: "scheduled" | "unreadable";
  readonly firstReminderAt: number;
  readonly nextReminderAt: number;
  readonly remindersSent: number;
  readonly lastSentAt: number | null;
  readonly deliveryUncertain: boolean;
}

export const progress = new Attribute("reminder-progress", jsonCodec<ReminderProgress>());
export const ending = new Attribute("reminder-ending", jsonCodec<Ending>());
const destination = new Attribute("sms-destination", stringCodec);
const stopSignal = new Channel("reminders-stopped", stringCodec);

const cadenceMs = 3 * 24 * 60 * 60 * 1000;
const retryDelayMs = 5_000;

export function decodeFill(value: unknown): Fill {
  const fill = value as Partial<Fill> | null;
  if (!fill || typeof fill.phoneNumber !== "string" ||
      !/^\+[1-9]\d{1,14}$/.test(fill.phoneNumber) ||
      typeof fill.firstReminder !== "string") {
    throw new TypeError("Expected an international phoneNumber and a firstReminder string");
  }
  return { phoneNumber: fill.phoneNumber, firstReminder: fill.firstReminder };
}

function parseFirstReminder(text: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([A-Za-z][\w.+-]*(?:\/[\w.+-]+)*)$/.exec(text.trim());
  if (!match) return undefined;
  const [, date, time, zone] = match;
  try {
    return Temporal.ZonedDateTime.from(`${date}T${time}[${zone}]`, {
      disambiguation: "reject",
      overflow: "reject",
    }).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function getProgress(context: Context): ReminderProgress {
  const current = progress.get(context);
  if (!current) throw new Error("Reminder schedule has not been initialized");
  return current;
}

// dex:group group-id:schedule group-label:"Set up reminders"
// dex:explanation text:"Read the chosen local time and schedule an immediate reminder when it is unreadable."
class ScheduleFirstReminder implements Step<Fill> {
  readonly inputCodec = jsonCodec<Fill>({ typeName: "Fill", decode: decodeFill });

  getStepType(): string {
    return "ScheduleFirstReminder";
  }

  execute(context: Context, fill: Fill): StepDecision {
    const chosenTime = parseFirstReminder(fill.firstReminder);
    const firstReminderAt = chosenTime ?? Date.now();
    destination.set(context, fill.phoneNumber);
    progress.set(context, {
      timeStatus: chosenTime === undefined ? "unreadable" : "scheduled",
      firstReminderAt,
      nextReminderAt: firstReminderAt,
      remindersSent: 0,
      lastSentAt: null,
      deliveryUncertain: false,
    });
    return goTo(WaitForReminder, undefined);
  }
}

// dex:group group-id:reminders group-label:"Send refill reminders"
// dex:explanation text:"Wait until the next reminder or retry is due, or wake early when reminders end."
class WaitForReminder implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "WaitForReminder";
  }

  waitFor(context: Context): Wait {
    const { nextReminderAt, deliveryUncertain } = getProgress(context);
    // The SDK's Timer wire format uses whole seconds. Round up to avoid sending early.
    const delayMs = Math.max(0, Math.ceil((nextReminderAt - Date.now()) / 1000) * 1000);
    return Wait.anyOf(
      stopSignal.forOne(),
      Timer.byDuration(
        delayMs,
        deliveryUncertain ? "sms-retry" : "reminder-due",
      ),
    );
  }

  execute(context: Context): StepDecision {
    if (ending.get(context)) return deadEnd();
    return goTo(SendReminder, undefined);
  }
}

// dex:group group-id:reminders group-label:"Send refill reminders"
// dex:explanation text:"Submit one SMS with a stable reference and persist its acceptance."
class SendReminder implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly sms: SmsGateway) {}

  getStepType(): string {
    return "SendReminder";
  }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 20_000,
      // A new Step execution must check for STOP before each attempt.
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(WaitToRetry),
    };
  }

  async execute(context: Context): Promise<StepDecision> {
    if (ending.get(context)) return deadEnd();
    const current = getProgress(context);
    const phoneNumber = destination.get(context);
    if (!phoneNumber) throw new Error("No SMS destination");
    const reminderNumber = current.remindersSent + 1;
    const fillKey = createHash("sha256").update(context.flowId).digest("hex");
    const reference = `refill-${fillKey}-${reminderNumber}`;

    context.cancellationSignal.throwIfAborted();
    await this.sms.send(phoneNumber, reference, context.cancellationSignal);

    const acceptedAt = Date.now();
    progress.set(context, {
      ...current,
      remindersSent: reminderNumber,
      lastSentAt: acceptedAt,
      nextReminderAt: acceptedAt + cadenceMs,
      deliveryUncertain: false,
    });
    return goTo(WaitForReminder, undefined);
  }
}

// dex:group group-id:reminders group-label:"Send refill reminders"
// dex:explanation text:"Keep the same reminder number when acceptance is uncertain and schedule a retry while active."
class WaitToRetry implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string {
    return "WaitToRetry";
  }

  execute(context: Context): StepDecision {
    const current = getProgress(context);
    progress.set(context, {
      ...current,
      nextReminderAt: Date.now() + retryDelayMs,
      deliveryUncertain: true,
    });
    if (ending.get(context)) return deadEnd();
    return goTo(WaitForReminder, undefined);
  }
}

export class PrescriptionReminderFlow implements Flow<Fill> {
  private readonly schedule = new ScheduleFirstReminder();
  private readonly wait = new WaitForReminder();
  private readonly send: SendReminder;
  private readonly retry = new WaitToRetry();

  constructor(sms: SmsGateway) {
    this.send = new SendReminder(sms);
  }

  getFlowType(): string {
    return "PrescriptionReminderFlow";
  }

  getSteps(): StepList<Fill> {
    return StepList.startStep(this.schedule).otherSteps(this.wait, this.send, this.retry);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress, ending, destination], channels: [stopSignal] };
  }

  endReminders(context: Context, reason: StopReason): RPCResult<Ending> {
    if (reason !== "refill" && reason !== "stop") throw new TypeError("Invalid stop reason");
    const recorded = ending.get(context);
    if (recorded) return { output: recorded };
    const result = { reason, stoppedAt: new Date().toISOString() };
    ending.set(context, result);
    stopSignal.publish(context, reason);
    return { output: result };
  }
}

declareRPCMethod(PrescriptionReminderFlow, "endReminders", {
  inputCodec: stringCodec,
  lockAttributes: [ending.lock()],
});
