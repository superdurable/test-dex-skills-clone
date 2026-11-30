import {
  Client, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, RpcLockConflictError,
} from "@superdurable/dex";
import {
  EndResult, PrescriptionReminderFlow, ReminderRequest, reminderAttributes as a,
} from "./reminder-flow.js";


export interface ReminderState {
  readonly flowStatus: string;
  /** SCHEDULED, or UNREADABLE_TIME_SENT_IMMEDIATELY when the chosen time could not be read. */
  readonly scheduleStatus?: string;
  readonly scheduleNote?: string;
  readonly firstReminderAtUtc?: string;
  readonly remindersSent: number;
  readonly remindersFailed: number;
  readonly lastFailure?: string;
  /** REFILLED or STOP once the reminders ended; undefined while they run. */
  readonly endedBy?: "REFILLED" | "STOP";
}

const flowIdFor = (prescriptionId: string) => `prescription-reminder-${prescriptionId}`;

/** Minimal boundary: start the process, trigger each user action, read its state. */
export class ReminderController {
  public constructor(private readonly client: Client, private readonly flow: PrescriptionReminderFlow) {}

  /** Called when a prescription is filled. Safe to repeat with identical input. */
  public async startReminders(request: ReminderRequest): Promise<{ flowId: string }> {
    const flowId = flowIdFor(request.prescriptionId);
    await this.client.startFlow(this.flow, flowId, request, {
      // Same request => same request ID, so a retried start attaches to the running Flow.
      requestId: `start:${flowId}:${request.patientPhone}:${request.firstReminderAt}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
    });
    return { flowId };
  }

  /** The patient refilled the prescription. */
  public async reportRefill(prescriptionId: string): Promise<EndResult> {
    return this.endReminders(prescriptionId, (id) => this.client.invokeRPC(this.flow.recordPrescriptionRefilled, id));
  }

  /** The patient replied STOP. */
  public async reportStopReply(prescriptionId: string): Promise<EndResult> {
    return this.endReminders(prescriptionId, (id) => this.client.invokeRPC(this.flow.recordPatientStopReply, id));
  }

  public async getState(prescriptionId: string): Promise<ReminderState> {
    const flowId = flowIdFor(prescriptionId);
    const [info, [status, note, firstAt, sent, failed, lastFail, ended]] = await Promise.all([
      this.client.describeFlow(flowId),
      this.client.getAttributes(flowId, a.scheduleStatus, a.scheduleNote, a.firstReminderAtUtc, a.remindersSent,
        a.remindersFailed, a.lastFailure, a.endedBy),
    ]);
    return {
      flowStatus: String(info.status),
      scheduleStatus: status,
      scheduleNote: note,
      firstReminderAtUtc: firstAt,
      remindersSent: sent ?? 0,
      remindersFailed: failed ?? 0,
      lastFailure: lastFail,
      endedBy: ended ? (ended as "REFILLED" | "STOP") : undefined,
    };
  }

  private async endReminders(
    prescriptionId: string,
    invoke: (flowId: string) => Promise<EndResult>,
  ): Promise<EndResult> {
    const flowId = flowIdFor(prescriptionId);
    for (let attempt = 0; ; attempt++) {
      try {
        return await invoke(flowId);
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError && attempt < 20) {
          // A reminder is being sent right now; the end is accepted right after it.
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          // Already closed: the stored end reason says who ended it.
          const state = await this.getState(prescriptionId);
          if (state.endedBy) return { endedNow: false, endedBy: state.endedBy };
        }
        throw error;
      }
    }
  }
}
