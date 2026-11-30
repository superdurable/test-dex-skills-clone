import {
  FlowTimeoutPolicy,
  IdReusePolicy,
  LongPollTimeoutError,
  stringCodec,
  FlowNotActiveOrNotFoundError,
  FlowClosingError,
  type Client,
} from "@superdurable/dex";
import {
  APPLICATION_LIMIT_MS,
  securityCheckUpdates,
  visaAttributes,
  VisaApplicationFlow,
  type ApplicationInput,
} from "./visa-flow.js";

export interface ApplicationState {
  readonly applicationStatus: string | undefined;
  readonly securityCheckStatus: string | undefined;
  readonly caseNumber: string | undefined;
  readonly pickupSlot: string | undefined;
}

const CLOSED_STATUSES = new Set(["completed", "refused", "submission failed", "check overdue", "expired"]);
const TERMINAL_CHECK_STATUSES = new Set(["approved", "refused"]);

export const flowIdFor = (applicationNumber: string): string => `visa-application-${applicationNumber}`;

/** Minimal controller: starts the process, triggers each user action, reads state. */
export class VisaController {
  public constructor(
    public readonly client: Client,
    public readonly flow: VisaApplicationFlow,
  ) {}

  /** Start the application. Repeating the same call attaches to the existing run. */
  public async startApplication(input: ApplicationInput): Promise<string> {
    const flowId = flowIdFor(input.applicationNumber);
    await this.client.startFlow(this.flow, flowId, input, {
      requestId: `start-${input.applicationNumber}`,
      idReusePolicy: IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
      timeoutMs: APPLICATION_LIMIT_MS,
      timeoutPolicy: FlowTimeoutPolicy.HANDLER,
      timeoutHandlerOptions: VisaApplicationFlow.timeoutHandlerOptions(),
    });
    return flowId;
  }

  /** User action: the traveler picks a passport pickup slot. False when no slot can be chosen now. */
  public async choosePickupSlot(applicationNumber: string, slot: string): Promise<boolean> {
    try {
      return await this.client.invokeRPC(this.flow.choosePickupSlot, flowIdFor(applicationNumber), { slot });
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return false;
      throw error;
    }
  }

  /** Current state, readable at any time, also after the application closed. */
  public async getState(applicationNumber: string): Promise<ApplicationState> {
    const a = visaAttributes;
    const [applicationStatus, securityCheckStatus, caseNumber, pickupSlot] = await this.client.getAttributes(
      flowIdFor(applicationNumber),
      a.applicationStatus,
      a.securityCheckStatus,
      a.caseNumber,
      a.pickupSlot,
    );
    return { applicationStatus, securityCheckStatus, caseNumber, pickupSlot };
  }

  /**
   * Live check status for the application screen. Yields the current status first, then every
   * change as it happens, until the check is decided, the application closes, or `signal` aborts.
   */
  public async *watchSecurityCheck(applicationNumber: string, signal?: AbortSignal): AsyncGenerator<string> {
    const flowId = flowIdFor(applicationNumber);
    let last: string | undefined;
    let resumeToken = "";
    // Open the stream position first so no change falls between the snapshot and the feed.
    const newest = await this.client.listStreamMessages(flowId, securityCheckUpdates, 1, "");
    resumeToken = newest.messages?.[0]?.resumeToken ?? "";
    const current = (await this.getState(applicationNumber)).securityCheckStatus;
    if (current !== undefined) {
      last = current;
      yield current;
      if (TERMINAL_CHECK_STATUSES.has(current)) return;
    }
    while (!signal?.aborted) {
      try {
        const message = await this.client.readStream(flowId, securityCheckUpdates, resumeToken, 30_000);
        resumeToken = message.resumeToken;
        if (message.value !== last) {
          last = message.value;
          yield message.value;
        }
        if (TERMINAL_CHECK_STATUSES.has(message.value)) return;
      } catch (error: unknown) {
        if (error instanceof LongPollTimeoutError) {
          const state = await this.getState(applicationNumber);
          if (state.securityCheckStatus !== last && state.securityCheckStatus !== undefined) {
            last = state.securityCheckStatus;
            yield last;
          }
          if (state.applicationStatus !== undefined && CLOSED_STATUSES.has(state.applicationStatus)) return;
          continue;
        }
        throw error;
      }
    }
  }

  /** Wait for the application to close and return its final outcome. */
  public async waitForOutcome(applicationNumber: string, timeoutMs: number): Promise<string> {
    const result = await this.client.waitForFlow(flowIdFor(applicationNumber), timeoutMs);
    if (result.status !== "completed") throw new Error(`application ${applicationNumber} ended ${result.status}`);
    return result.singleOutput(stringCodec);
  }
}
