import {
  Client,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
} from "@superdurable/dex";
import {
  AdoptionApplicationFlow,
  ApplicationRequest,
  CounselorDecision,
  DecisionResult,
  WithdrawalResult,
  applicationFlowId,
  applicationStatus,
  applicationVisitNumber,
  decidedBy,
  statusReason,
  stoppedVisitNumber,
} from "./adoption-application-flow.js";
import { HomeVisitFlow, HomeVisitRequest } from "./home-visit-flow.js";

export interface ApplicationState {
  readonly applicationNumber: string;
  /** "starting" until the first Step ran; then visit_pending | awaiting_decision | approved | declined | withdrawn. */
  readonly status: string;
  readonly visitNumber?: string;
  /** Present only after a withdrawal that actually stopped the visit. */
  readonly stoppedVisitNumber?: string;
  readonly reason?: string;
  readonly decidedBy?: string;
}

/** Retries a call that hit a short-lived Attribute lock held by a Step. */
async function withLockRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error: unknown) {
      if (!(error instanceof RpcLockConflictError) || attempt >= 8) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

/** The entry points of the shelter's adoption application. No authorization here: the caller's trusted layer does it. */
export class AdoptionController {
  public constructor(
    private readonly client: Client,
    private readonly applicationFlow: AdoptionApplicationFlow,
    private readonly homeVisitFlow: HomeVisitFlow,
  ) {}

  /** Starts an application. Repeating the same application number attaches to the existing one. */
  public async startApplication(request: ApplicationRequest): Promise<{ applicationNumber: string; started: boolean }> {
    try {
      await this.client.startFlow(this.applicationFlow, applicationFlowId(request.applicationNumber), request, {
        requestId: `start-application-${request.applicationNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
      return { applicationNumber: request.applicationNumber, started: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) {
        return { applicationNumber: request.applicationNumber, started: false };
      }
      throw error;
    }
  }

  /** The applicant withdraws. Never fails because the application is already closed. */
  public async withdraw(applicationNumber: string, reason?: string): Promise<WithdrawalResult> {
    try {
      return await withLockRetry(() =>
        this.client.invokeRPC(this.applicationFlow.withdrawApplication, applicationFlowId(applicationNumber), { reason }),
      );
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) {
        return (await this.getState(applicationNumber))?.status === "withdrawn" ? "already-withdrawn" : "ignored-already-decided";
      }
      throw error;
    }
  }

  /** The adoption counselor approves or declines. */
  public async decide(applicationNumber: string, decision: CounselorDecision): Promise<DecisionResult> {
    try {
      return await withLockRetry(() =>
        this.client.invokeRPC(this.applicationFlow.decideApplication, applicationFlowId(applicationNumber), decision),
      );
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) return "not-awaiting-decision";
      throw error;
    }
  }

  /** A partner shelter (or the visit team) starts a home visit directly, without an application. */
  public async startPartnerVisit(request: Omit<HomeVisitRequest, "applicationNumber">): Promise<void> {
    await this.client.startFlow(this.homeVisitFlow, request.visitNumber, request, {
      requestId: `start-${request.visitNumber}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
  }

  /** The visit team stops a visit by its visit number. */
  public async stopVisit(visitNumber: string, reason: string): Promise<string> {
    try {
      return await withLockRetry(() => this.client.invokeRPC(this.homeVisitFlow.stopHomeVisit, visitNumber, { reason }));
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError) return "already-finished";
      throw error;
    }
  }

  /** Current state, readable at any time, also after the application closed. */
  public async getState(applicationNumber: string): Promise<ApplicationState | undefined> {
    try {
      const [status, visitNumber, stopped, reason, decider] = await this.client.getAttributes(
        applicationFlowId(applicationNumber),
        applicationStatus,
        applicationVisitNumber,
        stoppedVisitNumber,
        statusReason,
        decidedBy,
      );
      return {
        applicationNumber,
        status: status ?? "starting",
        visitNumber,
        stoppedVisitNumber: stopped,
        reason,
        decidedBy: decider,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }
}
