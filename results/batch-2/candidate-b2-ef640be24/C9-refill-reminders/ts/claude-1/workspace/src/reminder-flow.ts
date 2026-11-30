import {
  Attribute, Channel, StepList, Timer, Wait, ExecuteFailure, goTo, gracefulComplete, jsonCodec, stringCodec, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { SmsGateway } from "./external.js";
import { parseFirstReminder } from "./schedule.js";

export const REMINDER_INTERVAL_MS = 3 * 24 * 60 * 60_000;

export interface RefillReminderStart {
  readonly prescriptionId: string;
  readonly patientPhone: string;
  /** Partner-entered text, e.g. "2026-12-01 09:00 Europe/Berlin". May be unreadable. */
  readonly firstReminderAt: string;
}
export type EndReason = "REFILLED" | "STOPPED";
export interface ReminderState {
  readonly status: "planning" | "reminding" | "ended";
  readonly endReason?: EndReason;
  readonly sentCount: number;
  /** Reminders given up on after the gateway kept failing. Not counted as sent. */
  readonly skippedCount: number;
  readonly firstReminderInput: string;
  readonly firstReminderReadable: boolean;
  readonly unreadableReason?: string;
  /** ISO instant of the first reminder; for unreadable input, the Flow start. */
  readonly firstReminderScheduledFor: string;
}

const startCodec = jsonCodec<RefillReminderStart>({
  typeName: "RefillReminderStart",
  decode: (v) => {
    const c = v as Partial<RefillReminderStart>;
    if (typeof c.prescriptionId !== "string" || typeof c.patientPhone !== "string") throw new TypeError("invalid start");
    // firstReminderAt is deliberately not validated here: unreadable text is a business case.
    return { prescriptionId: c.prescriptionId, patientPhone: c.patientPhone, firstReminderAt: String(c.firstReminderAt ?? "") };
  },
});
const stateCodec = jsonCodec<ReminderState>({ typeName: "ReminderState" });
interface Turn { readonly seq: number; readonly delayMs: number; readonly phone: string }
const turnCodec = jsonCodec<Turn>({ typeName: "ReminderTurn" });

const reminderState = new Attribute("reminder-state", stateCodec);
const endRequests = new Channel("end-requests", stringCodec);

// dex:group group-id:plan group-label:"Plan"
// dex:explanation text:"Reads the pharmacy's text time and schedules the first reminder, or right away if unreadable."
class PlanFirstReminder implements Step<RefillReminderStart> {
  public readonly inputCodec = startCodec;
  public getStepType(): string { return "PlanFirstReminder"; }
  public execute(context: Context, input: RefillReminderStart): StepDecision {
    const parsed = parseFirstReminder(input.firstReminderAt);
    const startedAtMs = context.flowStartedAt.getTime();
    const dueMs = parsed.readable ? parsed.instantMs : startedAtMs;
    reminderState.set(context, {
      status: "reminding", sentCount: 0, skippedCount: 0,
      firstReminderInput: input.firstReminderAt,
      firstReminderReadable: parsed.readable,
      ...(parsed.readable ? {} : { unreadableReason: parsed.reason }),
      firstReminderScheduledFor: new Date(dueMs).toISOString(),
    });
    return goTo(AwaitReminder, { seq: 1, delayMs: Math.max(0, dueMs - startedAtMs), phone: input.patientPhone });
  }
}

// dex:group group-id:wait group-label:"Wait"
// dex:explanation text:"Waits for the next reminder time, ending for good if the patient refilled or replied STOP."
class AwaitReminder implements Step<Turn> {
  public readonly inputCodec = turnCodec;
  public getStepType(): string { return "AwaitReminder"; }
  public waitFor(_context: Context, turn: Turn): Wait {
    // The end Channel is declared first so it wins when both are ready.
    return Wait.anyOf(endRequests.forOne(), Timer.byDuration(turn.delayMs, "next-reminder"));
  }
  public execute(context: Context, turn: Turn): StepDecision {
    if (!context.hasTimerFired()) {
      const reason = endRequests.results(context)[0] as EndReason;
      reminderState.set(context, { ...reminderState.get(context)!, status: "ended", endReason: reason });
      return gracefulComplete(reason);
    }
    return goTo(SendReminder, turn);
  }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Sends one reminder by SMS with a stable reference so a retry never texts twice."
class SendReminder implements Step<Turn> {
  public readonly inputCodec = turnCodec;
  public constructor(private readonly gateway: SmsGateway) {}
  public getStepType(): string { return "SendReminder"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      executeRetry: { initialIntervalMs: 2_000, backoffCoefficient: 2, maximumIntervalMs: 300_000, maximumAttempts: 10 },
      executeDurability: "sync",
      executeLoadChannels: [endRequests],
      executeFailure: ExecuteFailure.proceedTo(SkipFailedReminder),
    };
  }
  public async execute(context: AsyncContext, turn: Turn): Promise<StepDecision> {
    if (endRequests.size(context) > 0) {
      // An end request arrived after the wait fired: send nothing, let the wait consume it.
      return goTo(AwaitReminder, { ...turn, delayMs: 0 });
    }
    await this.gateway.send(
      { reference: `${context.flowId}:reminder:${turn.seq}`, phone: turn.phone, text: "Time to refill your prescription. Reply STOP to end reminders." },
      context.cancellationSignal,
    );
    const state = reminderState.get(context)!;
    reminderState.set(context, { ...state, sentCount: state.sentCount + 1 });
    return goTo(AwaitReminder, { seq: turn.seq + 1, delayMs: REMINDER_INTERVAL_MS, phone: turn.phone });
  }
}

// dex:group group-id:send group-label:"Send"
// dex:explanation text:"Gives up on one reminder the gateway kept failing, records it, and keeps the schedule going."
class SkipFailedReminder implements Step<Turn> {
  public readonly inputCodec = turnCodec;
  public getStepType(): string { return "SkipFailedReminder"; }
  public execute(context: Context, turn: Turn): StepDecision {
    const state = reminderState.get(context)!;
    reminderState.set(context, { ...state, skippedCount: state.skippedCount + 1 });
    return goTo(AwaitReminder, { seq: turn.seq + 1, delayMs: REMINDER_INTERVAL_MS, phone: turn.phone });
  }
}

export class RefillReminderFlow implements Flow<RefillReminderStart> {
  private readonly plan = new PlanFirstReminder();
  private readonly await = new AwaitReminder();
  private readonly send: SendReminder;
  private readonly skip = new SkipFailedReminder();
  public constructor(gateway: SmsGateway) { this.send = new SendReminder(gateway); }

  public getFlowType(): string { return "RefillReminderFlow"; }
  public getSteps(): StepList<RefillReminderStart> {
    return StepList.startStep(this.plan).otherSteps(this.await, this.send, this.skip);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [reminderState], channels: [endRequests] };
  }

  @rpc({})
  public recordRefill(context: Context): void { endRequests.publish(context, "REFILLED"); }
  @rpc({})
  public recordStopReply(context: Context): void { endRequests.publish(context, "STOPPED"); }
}

export { reminderState };
