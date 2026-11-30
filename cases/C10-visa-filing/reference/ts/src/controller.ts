/** A minimal controller: start an application, choose a pickup slot, and read the application screen. */

import {
  Client,
  FlowAlreadyStartedError,
  FlowTimeoutPolicy,
  InitialAttribute,
  LongPollTimeoutError,
  Registry,
  RpcLockConflictError,
  WorkerInvocationError,
  openBlobCache,
} from "@superdurable/dex";

import { FakeConsulatePortal, FakeNotificationService } from "./consulate-portal.js";
import {
  APPLICATION_DEADLINE_MS,
  APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE,
  AWAITING_PICKUP_SLOT,
  IN_SECURITY_CHECK,
  VisaApplicationFlow,
  applicationStatus,
  caseNumber,
  checkStatus,
  checkStatusChanges,
  pickupSlot,
  visaApplication,
  type CheckStatusChange,
  type VisaApplication,
} from "./visa-application-flow.js";

const STREAM_LONG_POLL_MS = 20_000;

export interface ApplicationScreen {
  readonly status: string | undefined;
  readonly caseNumber: string | undefined;
  /** The committed check status; every observed change is committed. */
  readonly checkStatus: string | undefined;
  readonly pickupSlot: string | undefined;
  /** Pass to readNextCheckStatusChange to follow later changes. */
  readonly resumeToken: string;
}

export interface CheckStatusUpdate {
  readonly change: CheckStatusChange | undefined;
  readonly resumeToken: string;
}

export class VisaApplicationController {
  public constructor(
    private readonly client: Client,
    private readonly flow: VisaApplicationFlow,
  ) {}

  /** Starts one run per application with the 14-day legal deadline; a repeated start starts nothing new. */
  public async startApplication(application: VisaApplication): Promise<string> {
    const flowId = applicationFlowId(application.applicationNumber);
    try {
      await this.client.startFlow(this.flow, flowId, application, {
        timeoutMs: APPLICATION_DEADLINE_MS,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        timeoutHandlerOptions: {
          methodTimeoutMs: 60_000,
          retry: { initialIntervalMs: 5_000, backoffCoefficient: 2, maximumAttempts: 10 },
        },
        attributes: [InitialAttribute.of(visaApplication, application)],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Returns false when the application is not waiting for a pickup slot. */
  public async choosePickupSlot(applicationNumber: string, slotId: string): Promise<boolean> {
    try {
      await this.client.invokeRPC(this.flow.choosePickupSlot, applicationFlowId(applicationNumber), { slotId });
      return true;
    } catch (error) {
      if (error instanceof RpcLockConflictError) {
        return false;
      }
      if (
        error instanceof WorkerInvocationError &&
        error.workerErrorType === APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE
      ) {
        return false;
      }
      throw error;
    }
  }

  /** What a newly opened screen shows: durable Attributes, plus the newest live check change. */
  public async openApplicationScreen(applicationNumber: string): Promise<ApplicationScreen> {
    const flowId = applicationFlowId(applicationNumber);
    const [status, consulateCaseNumber, committedCheckStatus, slot] = await this.client.getAttributes(
      flowId,
      applicationStatus,
      caseNumber,
      checkStatus,
      pickupSlot,
    );
    const newest = await this.client.listStreamMessages(flowId, checkStatusChanges, 1);
    const newestChange = newest.messages[0];
    return {
      status,
      caseNumber: consulateCaseNumber,
      checkStatus: committedCheckStatus,
      pickupSlot: slot,
      resumeToken: newestChange?.resumeToken ?? "",
    };
  }

  /** Long-polls for the next check status change after the resume token. */
  public async readNextCheckStatusChange(applicationNumber: string, resumeToken: string): Promise<CheckStatusUpdate> {
    try {
      const message = await this.client.readStream(
        applicationFlowId(applicationNumber),
        checkStatusChanges,
        resumeToken,
        STREAM_LONG_POLL_MS,
      );
      return { change: message.value, resumeToken: message.resumeToken };
    } catch (error) {
      if (error instanceof LongPollTimeoutError) {
        return { change: undefined, resumeToken };
      }
      throw error;
    }
  }
}

export function applicationFlowId(applicationNumber: string): string {
  return `visa-${applicationNumber}`;
}

export function newVisaApplicationController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): VisaApplicationController {
  const flow = new VisaApplicationFlow(new FakeConsulatePortal(), new FakeNotificationService());
  const cache = openBlobCache({ directory: ".dex-blob-cache/visa-applications", maxBytes: 1 << 28 });
  const client = new Client(new Registry([flow]), cache, { serverAddress });
  return new VisaApplicationController(client, flow);
}

/** Walks one application through every user action and screen read. */
export async function runVisaApplicationDemo(): Promise<void> {
  const controller = newVisaApplicationController();
  const application: VisaApplication = {
    applicationNumber: "A-1001",
    traveler: "traveler-42",
    documents: ["passport-scan.pdf", "photo.jpg"],
  };
  await controller.startApplication(application);

  let screen = await controller.openApplicationScreen(application.applicationNumber);
  console.log("screen opened", screen);
  let resumeToken = screen.resumeToken;
  while (screen.status === undefined || screen.status === IN_SECURITY_CHECK) {
    const update = await controller.readNextCheckStatusChange(application.applicationNumber, resumeToken);
    resumeToken = update.resumeToken;
    if (update.change !== undefined) {
      console.log("check status changed", update.change.status);
    }
    screen = await controller.openApplicationScreen(application.applicationNumber);
  }

  if (screen.status === AWAITING_PICKUP_SLOT) {
    await controller.choosePickupSlot(application.applicationNumber, "consulate-desk-2026-12-03T10:00");
  }
  console.log("final screen", await controller.openApplicationScreen(application.applicationNumber));
}
