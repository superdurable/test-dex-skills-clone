import { createHash } from "node:crypto";
import { FlowAlreadyStartedError } from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { adoptionFlowId, adoptionStartOptions, applicationState } from "./adoption.js";
import type { AdoptionApplicationFlow, Application, CounselorDecision } from "./adoption.js";
import type { VisitRequest } from "./home-visit.js";
import { isMissingOrClosed, retryLock } from "./visit-jobs.js";
import type { VisitJobs } from "./visit-jobs.js";

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function requestId(kind: string, input: object): string {
  return kind + ":" + createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export class ShelterController {
  constructor(
    private readonly client: Client,
    private readonly adoption: AdoptionApplicationFlow,
    private readonly visits: VisitJobs,
  ) {}

  async startApplication(application: Application) {
    const flowId = adoptionFlowId(application.applicationNumber);
    const runId = await this.client.startFlow(this.adoption, flowId, application,
      adoptionStartOptions(application, requestId("application", application)));
    return { applicationNumber: application.applicationNumber, runId };
  }

  async getApplication(applicationNumber: string) {
    const [state] = await this.client.getAttributes(adoptionFlowId(applicationNumber), applicationState);
    if (!state) throw new RequestError(404, "Application was not found");
    return state;
  }

  async withdraw(applicationNumber: string) {
    try {
      return await retryLock(() => this.client.invokeRPC(this.adoption.withdraw, adoptionFlowId(applicationNumber)));
    } catch (error) {
      if (!isMissingOrClosed(error)) throw error;
      const state = await this.getApplication(applicationNumber);
      if (state.status === "approved" || state.status === "declined" || state.status === "withdrawn") {
        return state;
      }
      throw new RequestError(409, "Application cannot accept a withdrawal in its current run");
    }
  }

  async decide(applicationNumber: string, decision: CounselorDecision) {
    try {
      return await retryLock(() => this.client.invokeRPC(
        this.adoption.proposeDecision, adoptionFlowId(applicationNumber), { decision },
      ));
    } catch (error) {
      if (!isMissingOrClosed(error)) throw error;
      await this.getApplication(applicationNumber);
      return { receipt: "closed" as const };
    }
  }

  startVisit(visit: VisitRequest) {
    return this.visits.start(visit, requestId("visit", visit));
  }

  async getVisit(visitNumber: string) {
    try {
      return await this.visits.read(visitNumber);
    } catch (error) {
      if (isMissingOrClosed(error)) throw new RequestError(404, "Visit was not found");
      throw error;
    }
  }

  async stopVisit(visitNumber: string) {
    const { runId } = await this.getVisit(visitNumber);
    await this.visits.stop({ visitNumber, runId });
    return this.visits.read(visitNumber, runId);
  }

  async retryVisit(visitNumber: string, previousRunId: string) {
    const previous = await this.getVisit(visitNumber);
    if (previous.previousRunId === previousRunId) return { visitNumber, runId: previous.runId };
    if (previous.runId !== previousRunId) {
      throw new RequestError(409, "The visit has a newer run");
    }

    const { applicationNumber, applicant, animal } = previous;
    const visit = { visitNumber, applicationNumber, applicant, animal };
    try {
      return await this.visits.start(visit, requestId("visit-retry", { previousRunId }), previousRunId);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      throw new RequestError(409, "A visit can be retried after the current run closes");
    }
  }
}
