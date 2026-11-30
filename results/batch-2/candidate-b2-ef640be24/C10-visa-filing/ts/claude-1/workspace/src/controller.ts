import {
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowTimeoutPolicy,
  IdReusePolicy,
  InitialAttribute,
  LongPollTimeoutError,
  type Client,
} from "@superdurable/dex";
import {
  APPLICATION_DEADLINE_MS,
  applicationStatus,
  caseNumber,
  checkState,
  checkStatusChanges,
  pickupSlot,
  traveler,
  type VisaApplicationFlow,
} from "./visa-application-flow.js";
import type { ApplicationStatus, CheckState, VisaApplication } from "./types.js";

export interface ApplicationView {
  readonly status: ApplicationStatus | undefined;
  readonly caseNumber: string | undefined;
  readonly checkStatus: CheckState | undefined;
  readonly pickupSlot: string | undefined;
}

const flowIdOf = (applicationNumber: string): string => `visa-application-${applicationNumber}`;

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class VisaApplicationController {
  public constructor(
    private readonly client: Client,
    private readonly flow: VisaApplicationFlow,
  ) {}

  /** Starts the application. Repeating it for the same application number attaches to the same run. */
  public async startApplication(application: VisaApplication): Promise<string> {
    const flowId = flowIdOf(application.applicationNumber);
    await this.client.startFlow(this.flow, flowId, application, {
      requestId: `start-${application.applicationNumber}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DEFAULT,
      timeoutMs: APPLICATION_DEADLINE_MS,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      timeoutHandlerOptions: { retry: { maximumAttempts: 5 } },
      attributes: [InitialAttribute.of(traveler, application.traveler)],
    });
    return flowId;
  }

  /** User action: the traveler picks a pickup slot. False when it is not possible (not approved, already chosen, or closed). */
  public async choosePickupSlot(applicationNumber: string, slot: string): Promise<boolean> {
    try {
      return await this.client.invokeRPC(this.flow.choosePickupSlot, flowIdOf(applicationNumber), slot);
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        return false;
      }
      throw error;
    }
  }

  /** Current state, also for a closed application. */
  public async getApplication(applicationNumber: string): Promise<ApplicationView> {
    const [status, case_, check, slot] = await this.client.getAttributes(
      flowIdOf(applicationNumber),
      applicationStatus,
      caseNumber,
      checkState,
      pickupSlot,
    );
    return { status: status as ApplicationStatus | undefined, caseNumber: case_, checkStatus: check, pickupSlot: slot };
  }

  /** Resolves with the final result once the application is closed. */
  public async waitForClosure(applicationNumber: string, timeoutMs: number): Promise<string> {
    const result = await this.client.waitForFlow(flowIdOf(applicationNumber), timeoutMs);
    return `${result.status}`;
  }

  /**
   * The application screen: yields the current check status first, then every later change as it
   * happens. Ends when the check reaches a final answer or the application closes.
   */
  public async *watchCheckStatus(applicationNumber: string, signal?: AbortSignal): AsyncGenerator<CheckState> {
    const flowId = flowIdOf(applicationNumber);
    // Subscribe from the retained head; the durable state tells which messages are already old.
    const current = (await this.getApplication(applicationNumber)).checkStatus;
    let lastSeq = 0;
    if (current !== undefined) {
      yield current;
      lastSeq = current.seq;
      if (isFinal(current)) {
        return;
      }
    }
    let token = "";
    while (!signal?.aborted) {
      try {
        const message = await this.client.readStream(flowId, checkStatusChanges, token, 30_000);
        token = message.resumeToken;
        if (message.value.seq > lastSeq) {
          lastSeq = message.value.seq;
          yield message.value;
          if (isFinal(message.value)) {
            return;
          }
        }
      } catch (error: unknown) {
        if (!(error instanceof LongPollTimeoutError)) {
          throw error;
        }
        if ((await this.client.describeFlow(flowId)).status !== "running") {
          return;
        }
      }
    }
  }
}

function isFinal(state: CheckState): boolean {
  return state.status === "approved" || state.status === "refused";
}
