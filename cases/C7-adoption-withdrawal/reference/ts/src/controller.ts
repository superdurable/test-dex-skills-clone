/** A minimal controller: start an application, withdraw or decide it, and read its state. */

import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  Registry,
  openBlobCache,
} from "@superdurable/dex";

import {
  AdoptionApplicationFlow,
  applicationStatus,
  stoppedVisitFlowId,
  type AdoptionApplication,
  type CounselorDecision,
} from "./adoption-application-flow.js";
import { HomeVisitFlow } from "./home-visit-flow.js";
import { FakeHomeVisitService } from "./visit-service.js";

export interface ApplicationState {
  readonly status: string | undefined;
  readonly stoppedVisitNumber: string | undefined;
}

export class AdoptionController {
  public constructor(
    private readonly client: Client,
    private readonly flow: AdoptionApplicationFlow,
  ) {}

  /** Starts one run per application number; a repeated start starts nothing new. */
  public async startApplication(application: AdoptionApplication): Promise<string> {
    const flowId = applicationFlowId(application.applicationNumber);
    try {
      await this.client.startFlow(this.flow, flowId, application);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) {
        throw error;
      }
    }
    return flowId;
  }

  /** Withdraws the application. Returns false when it was already closed, which changes nothing. */
  public async withdrawApplication(applicationNumber: string, reason: string): Promise<boolean> {
    try {
      await this.client.invokeRPC(this.flow.withdrawApplication, applicationFlowId(applicationNumber), reason);
      return true;
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError) {
        return false;
      }
      throw error;
    }
  }

  /** Sends the counselor's decision to the application. */
  public async decideApplication(applicationNumber: string, decision: CounselorDecision): Promise<void> {
    await this.client.invokeRPC(this.flow.decideApplication, applicationFlowId(applicationNumber), decision);
  }

  /** Reads the status and, after a withdrawal, the stopped visit number. */
  public async readApplicationState(applicationNumber: string): Promise<ApplicationState | undefined> {
    try {
      const [status, stoppedVisitNumber] = await this.client.getAttributes(
        applicationFlowId(applicationNumber),
        applicationStatus,
        stoppedVisitFlowId,
      );
      return { status, stoppedVisitNumber };
    } catch (error) {
      if (error instanceof FlowNotFoundError) {
        return undefined;
      }
      throw error;
    }
  }
}

export function applicationFlowId(applicationNumber: string): string {
  return `adoption-${applicationNumber}`;
}

export function newAdoptionController(
  serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801",
): AdoptionController {
  const homeVisitFlow = new HomeVisitFlow(new FakeHomeVisitService("pass"));
  // The Flow receives a Client provider in its constructor; it is called only during execute.
  let client: Client | undefined;
  const getClient = (): Client => {
    if (client === undefined) {
      throw new Error("the Dex Client is not open yet");
    }
    return client;
  };
  const applicationFlow = new AdoptionApplicationFlow(getClient, homeVisitFlow);
  const cache = openBlobCache({ directory: ".dex-blob-cache/adoption", maxBytes: 1 << 28 });
  client = new Client(new Registry([applicationFlow, homeVisitFlow]), cache, { serverAddress });
  return new AdoptionController(client, applicationFlow);
}
