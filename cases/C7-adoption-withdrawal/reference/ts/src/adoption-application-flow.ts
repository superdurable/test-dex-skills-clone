/** AdoptionApplicationFlow: home visit as a SubFlow, then the counselor; the applicant may withdraw. */

import {
  Attribute,
  Channel,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  StepList,
  StopType,
  SubFlow,
  SubFlowReusePolicy,
  Wait,
  forceFail,
  goTo,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
} from "@superdurable/dex";

import type { HomeVisitFlow } from "./home-visit-flow.js";
import type { HomeVisitResult } from "./visit-service.js";

/** A home visit that nobody stops ends on its own after 21 days. */
export const HOME_VISIT_TIMEOUT_MS = 21 * 24 * 60 * 60 * 1000;

const WITHDRAWN_PREFIX = "application withdrawn: ";

export interface AdoptionApplication {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
}

export interface CounselorDecision {
  readonly approve: boolean;
  readonly note: string;
}

export interface AdoptionOutcome {
  readonly outcome: "approved" | "declined";
  readonly note: string;
}

export type ApplicationStatus = "visiting" | "awaiting-counselor" | "approved" | "declined" | "withdrawn";

export const applicationStatus = new Attribute("applicationStatus", stringCodec);
export const stoppedVisitFlowId = new Attribute("stoppedVisitFlowId", stringCodec);
export const applicationWithdrawn = new Channel("applicationWithdrawn", stringCodec);
export const counselorDecided = new Channel(
  "counselorDecided",
  jsonCodec<CounselorDecision>({ typeName: "CounselorDecision" }),
);

const counselorDecisionCodec = jsonCodec<CounselorDecision>({ typeName: "CounselorDecision" });
const declineReasonCodec = stringCodec;

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record that the application is waiting for its home visit."
class OpenApplication implements Step<AdoptionApplication> {
  public getStepType(): string {
    return "OpenApplication";
  }

  public execute(context: Context, application: AdoptionApplication): StepDecision {
    applicationStatus.set(context, "visiting" satisfies ApplicationStatus);
    return goTo(RunHomeVisit, application);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Run the home visit job, or stop it when the applicant withdraws first."
class RunHomeVisit implements Step<AdoptionApplication> {
  public constructor(
    private readonly getClient: () => Client,
    private readonly homeVisitFlow: HomeVisitFlow,
  ) {}

  public getStepType(): string {
    return "RunHomeVisit";
  }

  public waitFor(_context: Context, application: AdoptionApplication): Wait {
    // The withdrawal comes first: it wins when both are ready.
    return Wait.anyOf(
      applicationWithdrawn.forOne(),
      SubFlow.run(
        this.homeVisitFlow,
        {
          applicationNumber: application.applicationNumber,
          applicant: application.applicant,
          animal: application.animal,
        },
        {
          timeoutMs: HOME_VISIT_TIMEOUT_MS,
          reusePolicy: SubFlowReusePolicy.RESTART_IF_PREVIOUS_EXITS_ABNORMALLY,
        },
      ),
    );
  }

  public async execute(context: Context, _application: AdoptionApplication): Promise<StepDecision> {
    const reasons = applicationWithdrawn.results(context);
    if (reasons.length > 0) {
      const visitFlowId = SubFlow.getFlowId(context);
      await this.stopHomeVisit(visitFlowId);
      stoppedVisitFlowId.set(context, visitFlowId);
      applicationStatus.set(context, "withdrawn" satisfies ApplicationStatus);
      return forceFail(WITHDRAWN_PREFIX + reasons[0]);
    }
    const visit = SubFlow.getConditionResults(context);
    if (visit.status !== "completed") {
      return goTo(CloseDeclined, `home visit ended without a result (${visit.status})`);
    }
    const result = visit.singleOutput(stringCodec) as HomeVisitResult;
    if (result !== "pass") {
      return goTo(CloseDeclined, "home visit failed");
    }
    applicationStatus.set(context, "awaiting-counselor" satisfies ApplicationStatus);
    return goTo(AwaitCounselorDecision, result);
  }

  /** Stops the visit so no visitor is sent; a missing or already closed visit counts as stopped. */
  private async stopHomeVisit(visitFlowId: string): Promise<void> {
    // Calling a field through this would hide the Step class from the Flow visualizer.
    const getClient = this.getClient;
    try {
      await getClient().stopFlow(visitFlowId, {
        type: StopType.CANCEL,
        reason: "adoption application withdrawn",
      });
    } catch (error) {
      if (
        !(error instanceof FlowNotFoundError) &&
        !(error instanceof FlowNotActiveOrNotFoundError) &&
        !(error instanceof FlowClosingError)
      ) {
        throw error;
      }
    }
  }
}

// dex:group group-id:counselor group-label:"Counselor"
// dex:explanation text:"Wait for the counselor's decision or a withdrawal, whichever comes first."
class AwaitCounselorDecision implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "AwaitCounselorDecision";
  }

  public waitFor(_context: Context, _visitResult: string): Wait {
    // The withdrawal comes first: it wins when both are ready.
    return Wait.anyOf(applicationWithdrawn.forOne(), counselorDecided.forOne());
  }

  public execute(context: Context, _visitResult: string): StepDecision {
    const reasons = applicationWithdrawn.results(context);
    if (reasons.length > 0) {
      applicationStatus.set(context, "withdrawn" satisfies ApplicationStatus);
      return forceFail(WITHDRAWN_PREFIX + reasons[0]);
    }
    const decision = counselorDecided.results(context)[0];
    const outcome: AdoptionOutcome = {
      outcome: decision.approve ? "approved" : "declined",
      note: decision.note,
    };
    applicationStatus.set(context, outcome.outcome satisfies ApplicationStatus);
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:decline group-label:"Declined"
// dex:explanation text:"Decline the application because the home visit did not pass."
class CloseDeclined implements Step<string> {
  public readonly inputCodec = declineReasonCodec;

  public getStepType(): string {
    return "CloseDeclined";
  }

  public execute(context: Context, reason: string): StepDecision {
    applicationStatus.set(context, "declined" satisfies ApplicationStatus);
    const outcome: AdoptionOutcome = { outcome: "declined", note: reason };
    return gracefulComplete(outcome);
  }
}

/** One adoption application; withdrawing it also stops the home visit it started. */
export class AdoptionApplicationFlow implements Flow<AdoptionApplication> {
  private readonly openApplication = new OpenApplication();
  private readonly runHomeVisit: RunHomeVisit;
  private readonly awaitCounselorDecision = new AwaitCounselorDecision();
  private readonly closeDeclined = new CloseDeclined();

  /**
   * @param getClient - Returns the Client that stops the visit; it is called only during execute.
   * @param homeVisitFlow - The registered home-visit Flow.
   */
  public constructor(getClient: () => Client, homeVisitFlow: HomeVisitFlow) {
    this.runHomeVisit = new RunHomeVisit(getClient, homeVisitFlow);
  }

  public getFlowType(): string {
    return "AdoptionApplicationFlow";
  }

  public getSteps(): StepList<AdoptionApplication> {
    return StepList.startStep(this.openApplication).otherSteps(
      this.runHomeVisit,
      this.awaitCounselorDecision,
      this.closeDeclined,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicationStatus, stoppedVisitFlowId],
      channels: [applicationWithdrawn, counselorDecided],
    };
  }

  /** Withdraws the application; it changes nothing once the counselor has decided. */
  @rpc({ inputCodec: stringCodec })
  public withdrawApplication(context: Context, reason: string): void {
    applicationWithdrawn.publish(context, reason);
  }

  /** Records the counselor's approval or decline. */
  @rpc({ inputCodec: counselorDecisionCodec })
  public decideApplication(context: Context, decision: CounselorDecision): void {
    counselorDecided.publish(context, decision);
  }
}
