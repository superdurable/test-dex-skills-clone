/** RefillReminderFlow: one run per prescription; reminders until a refill or STOP. */

import {
  Attribute,
  Channel,
  StepList,
  Timer,
  Wait,
  booleanCodec,
  doubleCodec,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import { parseLocalReminderTime } from "./reminder-time.js";
import type { FakeSmsGateway } from "./sms-gateway.js";

const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60_000;
const REMINDER_TEXT = "Your prescription is ready for a refill. Reply STOP to end these reminders.";

export type ReminderEnding = "refilled" | "opted-out";

/** The first turn carries the pharmacy's chosen time; later turns carry their reminder number. */
export interface ReminderTurn {
  readonly patientPhone: string;
  readonly firstReminderAt?: string;
  readonly reminderNumber?: number;
}

export const remindersSent = new Attribute("reminders-sent", doubleCodec);
export const endedBy = new Attribute("ended-by", stringCodec);
export const unreadableReminderTime = new Attribute("unreadable-time", booleanCodec);

export const refilled = new Channel("Refilled", voidCodec);
export const optedOut = new Channel("OptedOut", voidCodec);

// dex:group group-id:reminders group-label:"Reminders"
// dex:explanation text:"Wait for the reminder time, a refill, or STOP, then send the reminder or end the reminders."
class SendRefillReminder implements Step<ReminderTurn> {
  public readonly inputCodec = jsonCodec<ReminderTurn>({ typeName: "ReminderTurn" });

  public constructor(private readonly sms: FakeSmsGateway) {}

  public getStepType(): string {
    return "SendRefillReminder";
  }

  public getStepOptions(): StepOptions {
    return {
      waitForRetry: { maximumAttempts: 2 },
      waitForFailure: "proceed",
    };
  }

  public waitFor(context: Context, turn: ReminderTurn): Wait {
    return Wait.anyOf(Timer.byDuration(reminderDelayMs(context, turn)), refilled.forOne(), optedOut.forOne());
  }

  public execute(context: Context, turn: ReminderTurn): StepDecision {
    const reminderNumber = turn.reminderNumber ?? 1;
    if (context.waitForMethodFailed()) {
      // The chosen time was unreadable: send this reminder now instead of failing or waiting.
      if (turn.firstReminderAt !== undefined) {
        unreadableReminderTime.set(context, true);
      }
    } else if (!context.hasTimerFired()) {
      const ending: ReminderEnding = refilled.results(context).length > 0 ? "refilled" : "opted-out";
      endedBy.set(context, ending);
      return gracefulComplete(ending);
    }
    this.sms.sendText(turn.patientPhone, REMINDER_TEXT, `${context.flowId}-reminder-${reminderNumber}`);
    remindersSent.set(context, reminderNumber);
    return goTo(SendRefillReminder, { patientPhone: turn.patientPhone, reminderNumber: reminderNumber + 1 });
  }
}

// Timers take a delay: measure from Dex's scheduling time for this WaitFor, never the Worker clock.
function reminderDelayMs(context: Context, turn: ReminderTurn): number {
  if (turn.firstReminderAt === undefined) {
    return REMINDER_INTERVAL_MS;
  }
  const firstReminderInstant = parseLocalReminderTime(turn.firstReminderAt);
  const delaySeconds = Math.ceil((firstReminderInstant - context.firstAttemptAt.getTime()) / 1000);
  return Math.max(0, delaySeconds) * 1000;
}

export class RefillReminderFlow implements Flow<ReminderTurn> {
  private readonly sendRefillReminder: SendRefillReminder;

  public constructor(sms: FakeSmsGateway) {
    this.sendRefillReminder = new SendRefillReminder(sms);
  }

  public getFlowType(): string {
    return "RefillReminderFlow";
  }

  public getSteps(): StepList<ReminderTurn> {
    return StepList.startStep(this.sendRefillReminder);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [remindersSent, endedBy, unreadableReminderTime],
      channels: [refilled, optedOut],
    };
  }

  @rpc()
  public recordRefill(context: Context): void {
    refilled.publish(context, undefined);
  }

  @rpc()
  public optOutOfReminders(context: Context): void {
    optedOut.publish(context, undefined);
  }
}
