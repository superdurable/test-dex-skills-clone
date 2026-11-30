import { FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, RpcLockConflictError, type Client } from "@superdurable/dex";
import {
  endedBy, firstReminderRaw, lastMessageId, scheduleAnchorMs, sentCount, skippedCount, timeUnreadable,
  REMINDER_INTERVAL_MS, type PrescriptionReminderFlow, type PrescriptionInput,
} from "./flow.ts";

export interface PrescriptionState {
  readonly prescriptionId: string;
  readonly status: "active" | "ended" | "closed";
  /** Why reminders ended: "refilled" or "stop-reply"; absent while active. */
  readonly endedBy?: string;
  readonly remindersSent: number;
  readonly remindersSkipped: number;
  readonly chosenTime?: string;
  /** True when the pharmacy's time could not be read and the first reminder went out right away. */
  readonly chosenTimeUnreadable: boolean;
  readonly firstReminderAt?: string;
  readonly nextReminderAt?: string;
  readonly lastMessageId?: string;
}

const flowIdOf = (prescriptionId: string) => `prescription-${prescriptionId}`;

export class ReminderController {
  public constructor(private readonly client: Client, private readonly flow: PrescriptionReminderFlow) {}

  /** Idempotent: the same prescription id attaches to the existing run. */
  public async startReminders(input: PrescriptionInput): Promise<void> {
    try {
      await this.client.startFlow(this.flow, flowIdOf(input.prescriptionId), input, {
        requestId: `start-${input.prescriptionId}`, ignoreAlreadyStarted: true,
      });
    } catch (e) {
      if (e instanceof FlowAlreadyStartedError) throw new Error(`prescription ${input.prescriptionId} already has a different reminder run`);
      throw e;
    }
  }

  public refill(prescriptionId: string): Promise<PrescriptionState> { return this.end(prescriptionId, "refilled"); }
  public replyStop(prescriptionId: string): Promise<PrescriptionState> { return this.end(prescriptionId, "stop-reply"); }

  private async end(prescriptionId: string, reason: "refilled" | "stop-reply"): Promise<PrescriptionState> {
    const flowId = flowIdOf(prescriptionId);
    for (let attempt = 0; ; attempt++) {
      try {
        if (reason === "refilled") await this.client.invokeRPC(this.flow.markRefilled, flowId);
        else await this.client.invokeRPC(this.flow.markStopReply, flowId);
        break;
      } catch (e) {
        if (e instanceof RpcLockConflictError && attempt < 20) { await new Promise((r) => setTimeout(r, 100 + attempt * 50)); continue; }
        if (e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowClosingError) break; // already closed: report state
        throw e;
      }
    }
    return this.getState(prescriptionId);
  }

  public async getState(prescriptionId: string): Promise<PrescriptionState> {
    let values;
    try {
      values = await this.client.getAttributes(flowIdOf(prescriptionId),
        endedBy, sentCount, skippedCount, firstReminderRaw, timeUnreadable, scheduleAnchorMs, lastMessageId);
    } catch (e) {
      if (e instanceof FlowNotFoundError) throw new NotFound(prescriptionId);
      throw e;
    }
    const [ended, sent, skipped, raw, unreadable, anchor, msg] = values;
    const sentN = Number(sent ?? 0n);
    const skippedN = Number(skipped ?? 0n);
    const info = await this.client.describeFlow(flowIdOf(prescriptionId));
    const open = String(info.status).toLowerCase().includes("running");
    return {
      prescriptionId,
      status: ended ? (open ? "ended" : "closed") : "active",
      endedBy: ended || undefined,
      remindersSent: sentN, remindersSkipped: skippedN,
      chosenTime: raw, chosenTimeUnreadable: unreadable ?? false,
      firstReminderAt: anchor === undefined ? undefined : new Date(Number(anchor)).toISOString(),
      nextReminderAt: !ended && anchor !== undefined ? new Date(Number(anchor) + (sentN + skippedN) * REMINDER_INTERVAL_MS).toISOString() : undefined,
      lastMessageId: msg,
    };
  }
}

export class NotFound extends Error {}
