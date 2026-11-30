import {
  FlowAlreadyStartedError, FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError, RpcLockConflictError,
  FlowTimeoutPolicy, IdReusePolicy, InitialAttribute, type Client,
} from "@superdurable/dex";
import {
  AdoptionFlow, animalAttr, applicantAttr, applicationNumberAttr, declineReasonAttr, initialAttributes, status,
  stoppedVisitNumber, visitNumberAttr, visitResultAttr, type Application,
} from "./adoption.js";
import { HomeVisitFlow, VISIT_LIMIT_MS, visitJob, visitOutcome, type VisitJob } from "./visit.js";
import { randomUUID } from "node:crypto";

export interface ApplicationState {
  applicationNumber: string;
  applicant: string;
  animal: string;
  status: string;
  visitNumber: string;
  visitResult?: string;
  declineReason?: string;
  /** Set after a withdrawal that stopped a visit that was still going. */
  stoppedVisitNumber?: string;
}

/** Minimal controller: start the process, trigger every user action, read the state. */
export class Controller {
  public constructor(
    private readonly client: Client,
    private readonly adoption: AdoptionFlow,
    private readonly visits: HomeVisitFlow,
  ) {}

  // ---- adoption applications ----

  /** Starts the application. Repeating the same call attaches to the same application. */
  public async startApplication(app: Application): Promise<{ started: boolean }> {
    try {
      await this.client.startFlow(this.adoption, app.applicationNumber, app, {
        requestId: `start-application:${app.applicationNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: initialAttributes(app),
      });
      return { started: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return { started: false };
      throw error;
    }
  }

  public async getApplication(applicationNumber: string): Promise<ApplicationState | undefined> {
    try {
      const [st, app, applicant, animal, visit, result, reason, stopped] = await this.client.getAttributes(
        applicationNumber, status, applicationNumberAttr, applicantAttr, animalAttr, visitNumberAttr,
        visitResultAttr, declineReasonAttr, stoppedVisitNumber,
      );
      if (st === undefined) return undefined;
      return {
        applicationNumber: app ?? applicationNumber, applicant: applicant ?? "", animal: animal ?? "", status: st,
        visitNumber: visit ?? "", visitResult: result, declineReason: reason, stoppedVisitNumber: stopped,
      };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  /** The counselor's decision. */
  public async decide(applicationNumber: string, decision: "approve" | "decline"): Promise<string> {
    return this.rpc(applicationNumber, () => this.client.invokeRPC(this.adoption.decideApplication, applicationNumber, decision));
  }

  /** The applicant's withdrawal. A lock conflict is retried: a withdrawal is never refused for being busy. */
  public async withdraw(applicationNumber: string, reason = "applicant withdrew"): Promise<string> {
    return this.rpc(applicationNumber, () => this.client.invokeRPC(this.adoption.withdrawApplication, applicationNumber, reason));
  }

  private async rpc(applicationNumber: string, call: () => Promise<string>): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (error: unknown) {
        if (error instanceof RpcLockConflictError && attempt < 20) {
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          continue;
        }
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          const state = await this.getApplication(applicationNumber);
          return state ? `no_change:${state.status}` : "not_found";
        }
        throw error;
      }
    }
  }

  // ---- home visit jobs (visit team and partner shelters) ----

  /** Starts a home visit directly, as a partner shelter does. A new run replaces a finished one. */
  public async startVisit(visitNumber: string, job: VisitJob = {}, requestId: string = randomUUID()): Promise<{ started: boolean }> {
    try {
      await this.client.startFlow(this.visits, visitNumber, job, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        timeoutMs: VISIT_LIMIT_MS,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        attributes: [InitialAttribute.of(visitJob, job)],
      });
      return { started: true };
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return { started: false };
      throw error;
    }
  }

  /** Retry: books the visit again when the previous run is over. Does nothing while a run is going. */
  public retryVisit(visitNumber: string): Promise<{ started: boolean }> {
    return this.startVisit(visitNumber, {});
  }

  public async getVisit(visitNumber: string): Promise<{ visitNumber: string; running: boolean; outcome?: string } | undefined> {
    try {
      const info = await this.client.describeFlow(visitNumber);
      const [outcome] = await this.client.getAttributes(visitNumber, visitOutcome);
      return { visitNumber, running: info.status === "running", outcome };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  public async stopVisit(visitNumber: string): Promise<string> {
    try {
      return await this.client.invokeRPC(this.visits.stopVisit, visitNumber, "stopped by visit team");
    } catch (error: unknown) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return "already_ended";
      throw error;
    }
  }
}
