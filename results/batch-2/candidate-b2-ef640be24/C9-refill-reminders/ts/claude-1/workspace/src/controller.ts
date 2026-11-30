import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, IdReusePolicy, LongPollTimeoutError,
} from "@superdurable/dex";
import { reminderState, type RefillReminderStart, type RefillReminderFlow, type ReminderState } from "./reminder-flow.js";

const flowIdFor = (prescriptionId: string): string => `refill-reminders-${prescriptionId}`;

/** Minimal boundary: start, the two patient/pharmacy actions, and a state read. */
export class RefillReminderController {
  public constructor(private readonly client: Client, private readonly flow: RefillReminderFlow) {}

  public async startReminders(request: RefillReminderStart): Promise<"started" | "already-started"> {
    try {
      await this.client.startFlow(this.flow, flowIdFor(request.prescriptionId), request, {
        requestId: `start-${request.prescriptionId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return "started";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "already-started";
      throw error;
    }
  }

  /** The prescription was refilled. Returns the state that results (the first end reason wins). */
  public recordRefill(prescriptionId: string): Promise<ReminderState | undefined> {
    return this.endReminders(prescriptionId, (id) => this.client.invokeRPC(this.flow.recordRefill, id));
  }

  /** The patient replied STOP. */
  public recordStopReply(prescriptionId: string): Promise<ReminderState | undefined> {
    return this.endReminders(prescriptionId, (id) => this.client.invokeRPC(this.flow.recordStopReply, id));
  }

  /** Works for running and ended prescriptions. Undefined if unknown. */
  public async getState(prescriptionId: string): Promise<ReminderState | undefined> {
    try {
      const [state] = await this.client.getAttributes(flowIdFor(prescriptionId), reminderState);
      return state;
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  private async endReminders(prescriptionId: string, invoke: (flowId: string) => Promise<unknown>): Promise<ReminderState | undefined> {
    try {
      await invoke(flowIdFor(prescriptionId));
    } catch (error: unknown) {
      // A closed Flow already ended; its retained state says why.
      if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
    }
    try {
      // The RPC only queues the request; the Flow records the reason and closes. Bounded wait.
      await this.client.waitForFlow(flowIdFor(prescriptionId), 10_000);
    } catch (error: unknown) {
      if (!(error instanceof LongPollTimeoutError) && !(error instanceof FlowNotFoundError)) throw error;
    }
    return this.getState(prescriptionId);
  }
}
