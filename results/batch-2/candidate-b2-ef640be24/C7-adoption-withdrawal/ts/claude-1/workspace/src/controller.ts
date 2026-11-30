import {
  Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
  InitialAttribute, RpcLockConflictError,
} from "@superdurable/dex";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AdoptionApplicationFlow, animalAttribute, applicantAttribute, applicationNumberAttribute, counselorAttribute,
  homeVisitNumberFor, statusAttribute, stoppedVisitNumberAttribute, visitNumberAttribute, visitResultAttribute,
  type AdoptionApplication, type ApplicationStatus, type DecisionOutcome, type WithdrawOutcome,
} from "./adoption-application-flow.js";
import { HomeVisitFlow, visitEndReason, visitOutcome, type HomeVisitRequest } from "./home-visit-flow.js";

export interface ApplicationState {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
  readonly status: ApplicationStatus;
  readonly visitNumber?: string;
  readonly visitResult?: string;
  readonly counselor?: string;
  /** After a withdrawal: the visit that was stopped. Absent when no open visit existed to stop. */
  readonly stoppedVisitNumber?: string;
}

export interface HomeVisitState {
  readonly visitNumber: string;
  readonly outcome: string;
  readonly endReason?: string;
}

const applicationFlowId = (applicationNumber: string): string => `adoption-application-${applicationNumber}`;

/** Minimal boundary: starts the process, triggers every user action, reads state. */
export class AdoptionController {
  public constructor(
    private readonly client: Client,
    private readonly applicationFlow: AdoptionApplicationFlow,
    private readonly homeVisitFlow: HomeVisitFlow,
  ) {}

  /** Applicant submits. Returns "conflict" when the application number is already used by another submission. */
  public async submitApplication(application: AdoptionApplication): Promise<"accepted" | "conflict"> {
    try {
      await this.client.startFlow(this.applicationFlow, applicationFlowId(application.applicationNumber), application, {
        requestId: `submit-${application.applicationNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [
          InitialAttribute.of(applicationNumberAttribute, application.applicationNumber),
          InitialAttribute.of(applicantAttribute, application.applicant),
          InitialAttribute.of(animalAttribute, application.animal),
          InitialAttribute.of(statusAttribute, "submitted"),
        ],
      });
      return "accepted";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "conflict";
      throw error;
    }
  }

  /** Applicant withdraws. Wins over any concurrent visit result or counselor decision. */
  public async withdrawApplication(applicationNumber: string, reason = "withdrawn by applicant"): Promise<WithdrawOutcome | "unknown-application"> {
    const flowId = applicationFlowId(applicationNumber);
    try {
      return await this.retryOnLockConflict(() => this.client.invokeRPC(this.applicationFlow.withdrawApplication, flowId, reason));
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return "unknown-application";
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
      // The application closed first. The committed status says why.
      const state = await this.getApplicationState(applicationNumber);
      if (state === undefined) return "unknown-application";
      return state.status === "withdrawn" ? "already-withdrawn" : "ignored-already-decided";
    }
  }

  /** Adoption counselor approves. */
  public approveApplication(applicationNumber: string, counselor: string): Promise<DecisionOutcome | "unknown-application"> {
    return this.recordDecision(applicationNumber, "approved", counselor);
  }

  /** Adoption counselor declines. */
  public declineApplication(applicationNumber: string, counselor: string): Promise<DecisionOutcome | "unknown-application"> {
    return this.recordDecision(applicationNumber, "declined", counselor);
  }

  /** Staff: current state, also after the application closed. */
  public async getApplicationState(applicationNumber: string): Promise<ApplicationState | undefined> {
    try {
      const [number, applicant, animal, status, visitNumber, visitResult, counselor, stopped] =
        await this.client.getAttributes(
          applicationFlowId(applicationNumber), applicationNumberAttribute, applicantAttribute, animalAttribute,
          statusAttribute, visitNumberAttribute, visitResultAttribute, counselorAttribute, stoppedVisitNumberAttribute,
        );
      return {
        applicationNumber: number ?? applicationNumber, applicant: applicant ?? "", animal: animal ?? "",
        status: (status as ApplicationStatus | undefined) ?? "submitted",
        visitNumber, visitResult, counselor, stoppedVisitNumber: stopped,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** Partner shelters (and the visit team) start a home visit directly, with its own visit number. */
  public async startHomeVisit(request: HomeVisitRequest): Promise<"accepted" | "conflict"> {
    try {
      await this.client.startFlow(this.homeVisitFlow, request.visitNumber, request, {
        requestId: `start-${request.visitNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return "accepted";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "conflict";
      throw error;
    }
  }

  /** The visit team stops a visit by its number. */
  public async stopHomeVisit(visitNumber: string): Promise<"stopped" | "not-open"> {
    try {
      await this.client.stopFlow(visitNumber, { reason: "stopped by visit team" });
      return "stopped";
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) return "not-open";
      throw error;
    }
  }

  /** The visit team looks a visit up by its number. */
  public async getHomeVisitState(visitNumber: string): Promise<HomeVisitState | undefined> {
    try {
      const [outcome, endReason] = await this.client.getAttributes(visitNumber, visitOutcome, visitEndReason);
      const info = await this.client.describeFlow(visitNumber);
      return { visitNumber, outcome: outcome ?? info.status, endReason };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  public visitNumberFor(applicationNumber: string): string {
    return homeVisitNumberFor(applicationNumber);
  }

  private async recordDecision(
    applicationNumber: string, decision: "approved" | "declined", counselor: string,
  ): Promise<DecisionOutcome | "unknown-application"> {
    const flowId = applicationFlowId(applicationNumber);
    try {
      return await this.retryOnLockConflict(() =>
        this.client.invokeRPC(this.applicationFlow.recordCounselorDecision, flowId, { decision, counselor }));
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return "unknown-application";
      if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
      const state = await this.getApplicationState(applicationNumber);
      if (state === undefined) return "unknown-application";
      return state.status === "withdrawn" ? "rejected-withdrawn" : "rejected-already-decided";
    }
  }

  /** A held lock is contention, not failure: retry the idempotent RPC a few times. */
  private async retryOnLockConflict<T>(call: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (!(error instanceof RpcLockConflictError) || attempt >= 6) throw error;
        await sleep(100 * attempt);
      }
    }
  }
}
