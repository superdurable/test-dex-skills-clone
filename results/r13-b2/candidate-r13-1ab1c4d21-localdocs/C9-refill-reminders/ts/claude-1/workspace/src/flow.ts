import {
  Attribute, Channel, ExecuteFailure, StepList, StepRef, Timer, Wait,
  goTo, gracefulComplete, int64Codec, jsonCodec, stringCodec, booleanCodec, rpc,
  type Context, type AsyncContext, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { parseLocalDateTime } from "./localtime.ts";

export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

export interface PrescriptionInput {
  readonly prescriptionId: string;
  readonly phoneNumber: string;
  /** Text as entered by the pharmacy, e.g. "2026-12-01 09:00 Europe/Berlin". */
  readonly firstReminderAt: string;
  readonly messageText?: string;
}

const inputCodec = jsonCodec<PrescriptionInput>({
  typeName: "PrescriptionInput",
  decode: (value) => {
    const c = value as Partial<PrescriptionInput>;
    if (typeof c.prescriptionId !== "string" || typeof c.phoneNumber !== "string") throw new TypeError("invalid PrescriptionInput");
    return {
      prescriptionId: c.prescriptionId, phoneNumber: c.phoneNumber,
      firstReminderAt: typeof c.firstReminderAt === "string" ? c.firstReminderAt : String(c.firstReminderAt ?? ""),
      messageText: typeof c.messageText === "string" ? c.messageText : undefined,
    };
  },
});
interface Occurrence { readonly n: number; readonly input: PrescriptionInput }
const occurrenceCodec = jsonCodec<Occurrence>({
  typeName: "Occurrence",
  decode: (value) => {
    const c = value as Occurrence;
    if (typeof c.n !== "number" || typeof c.input !== "object") throw new TypeError("invalid Occurrence");
    return c;
  },
});

// State visible to pharmacists (read with client.getAttributes, also after the Flow closed).
export const endedBy = new Attribute("ended-by", stringCodec); // "" / unset = active; "refilled" | "stop-reply"
export const sentCount = new Attribute("sent-count", int64Codec);
export const timeUnreadable = new Attribute("time-unreadable", booleanCodec);
export const firstReminderRaw = new Attribute("first-reminder-raw", stringCodec);
export const scheduleAnchorMs = new Attribute("schedule-anchor-ms", int64Codec);
export const skippedCount = new Attribute("skipped-count", int64Codec);
export const lastMessageId = new Attribute("last-message-id", stringCodec);
export const endSignal = new Channel("end-signal", stringCodec);

export interface SmsConfig { readonly baseUrl: string }

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Reads the pharmacy's chosen time, or falls back to sending right away."
class ScheduleFirstReminder implements Step<PrescriptionInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string { return "ScheduleFirstReminder"; }
  public execute(context: Context, input: PrescriptionInput): StepDecision {
    const parsed = parseLocalDateTime(input.firstReminderAt);
    firstReminderRaw.set(context, input.firstReminderAt);
    sentCount.set(context, 0n);
    skippedCount.set(context, 0n);
    if (parsed === undefined) {
      timeUnreadable.set(context, true);
      scheduleAnchorMs.set(context, BigInt(Date.now()));
    } else {
      timeUnreadable.set(context, false);
      scheduleAnchorMs.set(context, BigInt(parsed));
    }
    return goTo(AwaitReminder, { n: 0, input });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Waits for the next reminder time or for the end signal, then decides under a lock."
class AwaitReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public getStepType(): string { return "AwaitReminder"; }
  public getStepOptions(): StepOptions {
    // Short, no external call: RPCs that end the reminders share this lock, so no send is decided after they commit.
    return { executeLockAttributes: [endedBy.lock()] };
  }
  public waitFor(context: Context, occ: Occurrence): Wait {
    const anchor = Number(scheduleAnchorMs.get(context));
    const dueMs = anchor + occ.n * REMINDER_INTERVAL_MS;
    const delay = Math.max(1000, Math.ceil((dueMs - Date.now()) / 1000) * 1000);
    return Wait.anyOf(endSignal.forOne(), Timer.byDuration(delay, "next-reminder"));
  }
  public execute(context: Context, occ: Occurrence): StepDecision {
    const ended = endedBy.get(context);
    if (ended) return gracefulComplete(`ended:${ended}`);
    return goTo(SendReminder, occ);
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Sends one text message with a fixed reference so repeats are dropped by the gateway."
class SendReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public constructor(private readonly sms: SmsConfig) {}
  public getStepType(): string { return "SendReminder"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 1_000_000, totalDurationMs: 6 * 60 * 60 * 1000 },
      executeFailure: ExecuteFailure.proceedTo(SkipReminder),
    };
  }
  public async execute(context: AsyncContext, occ: Occurrence): Promise<StepDecision> {
    // Same reference on every retry / overlapping attempt of this reminder.
    const reference = `rx-${occ.input.prescriptionId}-reminder-${occ.n}`;
    const response = await fetch(`${this.sms.baseUrl}/sms/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reference, phone_number: occ.input.phoneNumber, tag: reference,
        text: occ.input.messageText ?? `Reminder: your prescription ${occ.input.prescriptionId} is ready to be refilled.`,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(20_000)]),
    });
    if (!response.ok) throw new Error(`sms gateway ${response.status}`); // 504 after apply: retry is deduplicated by reference
    const body = (await response.json()) as { message_id?: string };
    sentCount.set(context, sentCount.get(context) + 1n);
    if (body.message_id) lastMessageId.set(context, body.message_id);
    return goTo(AwaitReminder, { n: occ.n + 1, input: occ.input });
  }
}

// dex:group group-id:remind group-label:"Remind"
// dex:explanation text:"Gives up on one reminder the gateway kept refusing, counts it, and continues the schedule."
class SkipReminder implements Step<Occurrence> {
  public readonly inputCodec = occurrenceCodec;
  public getStepType(): string { return "SkipReminder"; }
  public execute(context: Context, occ: Occurrence): StepDecision {
    skippedCount.set(context, skippedCount.get(context) + 1n);
    return goTo(AwaitReminder, { n: occ.n + 1, input: occ.input });
  }
}

export class PrescriptionReminderFlow implements Flow<PrescriptionInput> {
  private readonly schedule = new ScheduleFirstReminder();
  private readonly await = new AwaitReminder();
  private readonly send: SendReminder;
  private readonly skip = new SkipReminder();
  public constructor(sms: SmsConfig) { this.send = new SendReminder(sms); }
  public getFlowType(): string { return "PrescriptionReminderFlow"; }
  public getSteps(): StepList<PrescriptionInput> {
    return StepList.startStep(this.schedule).otherSteps(this.await, this.send, this.skip);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [endedBy, sentCount, timeUnreadable, firstReminderRaw, scheduleAnchorMs, skippedCount, lastMessageId],
      channels: [endSignal],
    };
  }

  @rpc({ outputCodec: stringCodec, lockAttributes: [endedBy.lock()] })
  public markRefilled(context: Context): RPCResult<string> { return endReminders(context, "refilled"); }

  @rpc({ outputCodec: stringCodec, lockAttributes: [endedBy.lock()] })
  public markStopReply(context: Context): RPCResult<string> { return endReminders(context, "stop-reply"); }
}

function endReminders(context: Context, reason: string): RPCResult<string> {
  const existing = endedBy.get(context);
  if (existing) return { output: existing }; // first reason wins
  endedBy.set(context, reason);
  endSignal.publish(context, reason);
  return { output: reason };
}
