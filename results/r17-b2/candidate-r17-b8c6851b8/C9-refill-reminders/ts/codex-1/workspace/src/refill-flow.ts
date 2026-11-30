import { createHash } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepAttemptProgress,
  StepList,
  Timer,
  Wait,
  forceComplete,
  goTo,
  jsonCodec,
  rpc,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { SmsGateway } from "./sms.js";

const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60 * 1_000;
const RETRY_DELAY_MS = 30_000;

export interface FillInput {
  readonly phoneNumber: string;
  readonly firstReminder: string;
}

export function decodeFill(value: unknown): FillInput {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Expected an object with phoneNumber and firstReminder");
  }
  const { phoneNumber, firstReminder } = value as Partial<FillInput>;
  if (typeof phoneNumber !== "string" || !phoneNumber.trim() || phoneNumber.length > 64) {
    throw new TypeError("phoneNumber must be a nonempty string up to 64 characters");
  }
  if (typeof firstReminder !== "string") {
    throw new TypeError("firstReminder must be a string");
  }
  return { phoneNumber: phoneNumber.trim(), firstReminder };
}

export type EndReason = "refilled" | "stop_reply";

interface StopInput {
  readonly reason: EndReason;
}

const stopCodec = jsonCodec<StopInput>({
  typeName: "StopRemindersInput",
  decode(value) {
    const reason = (value as Partial<StopInput> | null)?.reason;
    if (reason !== "refilled" && reason !== "stop_reply") {
      throw new TypeError("Invalid end reason");
    }
    return { reason };
  },
});

interface Progress {
  readonly scheduleStatus: "pending" | "scheduled" | "unreadable";
  readonly nextReminderAtMs: number | null;
  readonly remindersSent: number;
  readonly deliveryUnconfirmed: boolean;
  readonly endReason: EndReason | null;
}

const initialProgress: Progress = {
  scheduleStatus: "pending",
  nextReminderAtMs: null,
  remindersSent: 0,
  deliveryUnconfirmed: false,
  endReason: null,
};

export const progress = new Attribute("reminder-progress", jsonCodec<Progress>()).writesRequireLock();
const fill = new Attribute("fill", jsonCodec<FillInput>({ typeName: "Fill", decode: decodeFill }));
const ended = new Channel("reminders-ended", stopCodec);

function reminderTime(text: string): number | null {
  const match = /^(\d{4}-\d{2}-\d{2})[ \t]+(\d{2}:\d{2})[ \t]+([A-Za-z][A-Za-z0-9_+/-]*)$/.exec(text.trim());
  if (!match) return null;
  const [, date, time, zone] = match;
  try {
    const local = Temporal.PlainDateTime.from(`${date}T${time}`);
    return local.toZonedDateTime(zone, { disambiguation: "reject" }).epochMilliseconds;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export function reminderStatus(state: Progress = initialProgress) {
  return {
    status: state.endReason ? "ended" : "active",
    endReason: state.endReason,
    scheduleStatus: state.scheduleStatus,
    nextReminderAt: state.nextReminderAtMs === null ? null : new Date(state.nextReminderAtMs).toISOString(),
    remindersSent: state.remindersSent,
    deliveryUnconfirmed: state.deliveryUnconfirmed,
  };
}

interface ReminderAttempt {
  readonly retryAtMs?: number;
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Read the chosen local time and mark unreadable schedules for immediate delivery."
class ScheduleReminder implements Step<FillInput> {
  readonly inputCodec = jsonCodec<FillInput>({ typeName: "Fill", decode: decodeFill });

  getStepType(): string {
    return "ScheduleReminder";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  execute(context: Context, input: FillInput): StepDecision {
    const chosenAtMs = reminderTime(input.firstReminder);
    const state = progress.get(context) ?? initialProgress;
    const scheduled: Progress = {
      ...state,
      scheduleStatus: chosenAtMs === null ? "unreadable" : "scheduled",
      nextReminderAtMs: state.endReason ? null : chosenAtMs ?? Date.now(),
    };
    progress.set(context, scheduled);

    if (scheduled.endReason) return forceComplete(reminderStatus(scheduled));

    fill.set(context, input);
    return goTo(SendReminder, {});
  }
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait until a reminder is due or reminders end, then send a single reminder."
class SendReminder implements Step<ReminderAttempt> {
  constructor(private readonly sms: SmsGateway) {}

  getStepType(): string {
    return "SendReminder";
  }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [progress.lock()],
      executeMethodTimeoutMs: 10_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(RetryReminder),
    };
  }

  waitFor(context: Context, attempt: ReminderAttempt): Wait {
    const state = progress.get(context)!;
    if (state.endReason) return Wait.skipImmediately();

    const dueMs = Math.max(state.nextReminderAtMs!, attempt.retryAtMs ?? 0);
    const waitMs = Math.max(0, Math.ceil((dueMs - Date.now()) / 1_000) * 1_000);
    return Wait.anyOf(Timer.byDuration(waitMs, "reminder-due"), ended.forOne());
  }

  async execute(context: Context): Promise<StepDecision> {
    // Re-read under the lock. The stop may have committed after the Timer won.
    const state = progress.get(context)!;
    if (state.endReason) return forceComplete(reminderStatus(state));

    const remindersSent = state.remindersSent + 1;
    const reference = createHash("sha256")
      .update(JSON.stringify([context.flowId, remindersSent]))
      .digest("hex");
    await this.sms.send(fill.get(context)!.phoneNumber, reference, context.cancellationSignal);

    progress.set(context, {
      ...state,
      remindersSent,
      nextReminderAtMs: Date.now() + REMINDER_INTERVAL_MS,
      deliveryUnconfirmed: false,
    });
    return goTo(SendReminder, {});
  }
}

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Record an unconfirmed send and arrange a retry using the same reminder reference."
class RetryReminder implements Step<ReminderAttempt> {
  getStepType(): string {
    return "RetryReminder";
  }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [progress.lock()] };
  }

  execute(context: Context): StepDecision {
    const state = progress.get(context)!;
    const updated: Progress = {
      ...state,
      deliveryUnconfirmed: state.deliveryUnconfirmed ||
        context.recoveryError?.attemptProgress !== StepAttemptProgress.NOT_STARTED,
    };
    progress.set(context, updated);
    if (updated.endReason) return forceComplete(reminderStatus(updated));
    return goTo(SendReminder, { retryAtMs: Date.now() + RETRY_DELAY_MS });
  }
}

export class PrescriptionRefillFlow implements Flow<FillInput> {
  private readonly scheduleReminder = new ScheduleReminder();
  private readonly sendReminder: SendReminder;
  private readonly retryReminder = new RetryReminder();

  constructor(sms: SmsGateway) {
    this.sendReminder = new SendReminder(sms);
  }

  getFlowType(): string {
    return "PrescriptionRefillFlow";
  }

  getSteps(): StepList<FillInput> {
    return StepList.startStep(this.scheduleReminder).otherSteps(this.sendReminder, this.retryReminder);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress, fill], channels: [ended] };
  }

  @rpc({
    inputCodec: stopCodec,
    lockAttributes: [progress.lock()],
    timeoutMs: 20_000,
    lockWaitMs: 12_000,
  })
  endReminders(context: Context, input: StopInput): RPCResult<{ endReason: EndReason }> {
    const state = progress.get(context) ?? initialProgress;
    if (state.endReason) return { output: { endReason: state.endReason } };

    progress.set(context, { ...state, endReason: input.reason, nextReminderAtMs: null });
    ended.publish(context, input);
    return { output: { endReason: input.reason } };
  }
}
