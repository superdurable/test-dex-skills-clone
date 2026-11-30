import {
  Attribute, Channel, ExecuteFailure, LongPollTimeoutError, StepList, StepMovement, Wait, goTo, gracefulComplete,
  jsonCodec, rpc, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";

export interface AdoptionApplication {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
}

/** How the application reaches the separate HomeVisitFlow. Implemented with the Dex Client. */
export interface HomeVisits {
  /** Idempotent start; the visit number is the visit Flow's ID. */
  startHomeVisit(visitNumber: string, applicationNumber: string): Promise<void>;
  /** Waits up to timeoutMs. Returns "pending" while the visit is open; a visit that did not end with pass counts as "fail". */
  waitForHomeVisitResult(visitNumber: string, timeoutMs: number): Promise<"pass" | "fail" | "pending">;
  /** Returns true when an open visit was stopped, false when it had already ended. */
  stopHomeVisit(visitNumber: string, reason: string): Promise<boolean>;
}

export type ApplicationStatus =
  | "submitted" | "visit-in-progress" | "awaiting-counselor" | "approved" | "declined" | "withdrawn";

export interface CounselorDecision {
  readonly decision: "approved" | "declined";
  readonly counselor: string;
}

export type WithdrawOutcome = "withdrawn" | "already-withdrawn" | "ignored-already-decided";
export type DecisionOutcome =
  | "recorded" | "rejected-withdrawn" | "rejected-visit-not-passed" | "rejected-already-decided";

const applicationCodec = jsonCodec<AdoptionApplication>({
  typeName: "AdoptionApplication",
  decode: (value) => {
    const c = value as Partial<AdoptionApplication>;
    if (typeof c.applicationNumber !== "string" || typeof c.applicant !== "string" || typeof c.animal !== "string") {
      throw new TypeError("invalid AdoptionApplication");
    }
    return { applicationNumber: c.applicationNumber, applicant: c.applicant, animal: c.animal };
  },
});
const decisionCodec = jsonCodec<CounselorDecision>({
  typeName: "CounselorDecision",
  decode: (value) => {
    const c = value as Partial<CounselorDecision>;
    if ((c.decision !== "approved" && c.decision !== "declined") || typeof c.counselor !== "string") {
      throw new TypeError("invalid CounselorDecision");
    }
    return { decision: c.decision, counselor: c.counselor };
  },
});

export const homeVisitNumberFor = (applicationNumber: string): string => `home-visit-${applicationNumber}`;

// State. Set at start by the caller (business facts); the Flow owns everything after.
export const applicationNumberAttribute = new Attribute("application-number", stringCodec);
export const applicantAttribute = new Attribute("applicant", stringCodec);
export const animalAttribute = new Attribute("animal", stringCodec);
export const statusAttribute = new Attribute("status", stringCodec);
export const visitNumberAttribute = new Attribute("visit-number", stringCodec);
export const visitResultAttribute = new Attribute("visit-result", stringCodec);
/** Set only when a withdrawal really stopped a still-open visit. */
export const stoppedVisitNumberAttribute = new Attribute("stopped-visit-number", stringCodec);
export const counselorAttribute = new Attribute("counselor", stringCodec);
const counselorDecisions = new Channel("counselor-decisions", decisionCodec);

const get = (context: Context): ApplicationStatus => (statusAttribute.get(context) as ApplicationStatus | undefined) ?? "submitted";
const isDecided = (status: ApplicationStatus): boolean => status === "approved" || status === "declined";

// Every Step that changes the status takes the status lock, as the RPCs do, so a withdrawal and any
// other change are serialized and each one checks the committed status first. Withdrawn always wins.

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Starts the home visit as its own job, unless the applicant already withdrew."
class StartHomeVisit implements Step<AdoptionApplication> {
  public readonly inputCodec = applicationCodec;

  public constructor(private readonly visits: HomeVisits) {}

  public getStepType(): string {
    return "StartHomeVisit";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttribute.lock()], executeRetry: { maximumAttempts: 5 }, executeMethodTimeoutMs: 30_000 };
  }

  public async execute(context: AsyncContext, application: AdoptionApplication): Promise<StepDecision> {
    if (get(context) !== "submitted") {
      return gracefulComplete("withdrawn");
    }
    const visitNumber = homeVisitNumberFor(application.applicationNumber);
    await this.visits.startHomeVisit(visitNumber, application.applicationNumber);
    visitNumberAttribute.set(context, visitNumber);
    statusAttribute.set(context, "visit-in-progress");
    return goTo(AwaitHomeVisit, visitNumber);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Waits for the home visit job to end; a withdrawal cancels this wait."
class AwaitHomeVisit implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly visits: HomeVisits) {}

  public getStepType(): string {
    return "AwaitHomeVisit";
  }

  public getStepOptions(): StepOptions {
    return {
      // The visit ends itself within 21 days, so this wait always ends.
      executeMethodTimeoutMs: 22 * 24 * 60 * 60_000,
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 22 * 24 * 60 * 60_000 },
    };
  }

  public async execute(context: AsyncContext, visitNumber: string): Promise<StepDecision> {
    while (!context.cancellationSignal.aborted) {
      try {
        const result = await this.visits.waitForHomeVisitResult(visitNumber, 30_000);
        if (result !== "pending") {
          return goTo(RecordVisitResult, result);
        }
      } catch (error: unknown) {
        if (!(error instanceof LongPollTimeoutError)) {
          // The visit service lookup failed this round; look again after the next heartbeat.
        }
      }
      await context.recordHeartbeat("waiting");
    }
    throw new Error("waiting for the home visit canceled");
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Stores the visit result: a failed visit declines the application, a passed one goes to the counselor."
class RecordVisitResult implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecordVisitResult";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [statusAttribute.lock()] };
  }

  public execute(context: Context, result: string): StepDecision {
    if (get(context) !== "visit-in-progress") {
      return gracefulComplete("withdrawn");
    }
    visitResultAttribute.set(context, result);
    if (result === "pass") {
      statusAttribute.set(context, "awaiting-counselor");
      return goTo(AwaitCounselorDecision, undefined);
    }
    statusAttribute.set(context, "declined");
    return gracefulComplete("declined");
  }
}

// dex:group group-id:decision group-label:"Counselor decision"
// dex:explanation text:"Waits for the adoption counselor's decision on an application with a passed visit."
class AwaitCounselorDecision implements Step<void> {
  public getStepType(): string {
    return "AwaitCounselorDecision";
  }

  public waitFor(): Wait {
    return Wait.until(counselorDecisions.forOne());
  }

  public execute(context: Context): StepDecision {
    // The RPC already wrote the status under the lock; this Step only closes the application.
    return gracefulComplete(get(context));
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Stops the home visit if it is still open, records its number, and closes the application as withdrawn."
class CloseWithdrawnApplication implements Step<void> {
  public constructor(private readonly visits: HomeVisits) {}

  public getStepType(): string {
    return "CloseWithdrawnApplication";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 10 }, executeMethodTimeoutMs: 30_000 };
  }

  public async execute(context: AsyncContext): Promise<StepDecision> {
    const visitNumber = visitNumberAttribute.get(context);
    if (visitNumber !== undefined && visitResultAttribute.get(context) === undefined) {
      // Stopping is idempotent: a retry after a lost response finds the visit already closed.
      const stopped = await this.visits.stopHomeVisit(visitNumber, "application withdrawn");
      if (stopped) {
        stoppedVisitNumberAttribute.set(context, visitNumber);
      }
    }
    return gracefulComplete("withdrawn");
  }
}

export class AdoptionApplicationFlow implements Flow<AdoptionApplication> {
  private readonly startHomeVisit: StartHomeVisit;
  private readonly awaitHomeVisit: AwaitHomeVisit;
  private readonly recordVisitResult = new RecordVisitResult();
  private readonly awaitCounselorDecision = new AwaitCounselorDecision();
  private readonly closeWithdrawnApplication: CloseWithdrawnApplication;

  public constructor(visits: HomeVisits) {
    this.startHomeVisit = new StartHomeVisit(visits);
    this.awaitHomeVisit = new AwaitHomeVisit(visits);
    this.closeWithdrawnApplication = new CloseWithdrawnApplication(visits);
  }

  public getFlowType(): string {
    return "AdoptionApplicationFlow";
  }

  public getSteps(): StepList<AdoptionApplication> {
    return StepList.startStep(this.startHomeVisit).otherSteps(
      this.awaitHomeVisit, this.recordVisitResult, this.awaitCounselorDecision, this.closeWithdrawnApplication,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        applicationNumberAttribute, applicantAttribute, animalAttribute, statusAttribute, visitNumberAttribute,
        visitResultAttribute, stoppedVisitNumberAttribute, counselorAttribute,
      ],
      channels: [counselorDecisions],
    };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [statusAttribute.lock()] })
  public withdrawApplication(context: Context, _reason: string): RPCResult<WithdrawOutcome> {
    const status = get(context);
    if (status === "withdrawn") return { output: "already-withdrawn" };
    if (isDecided(status)) return { output: "ignored-already-decided" };
    statusAttribute.set(context, "withdrawn");
    return {
      output: "withdrawn",
      cancelingSteps: [StartHomeVisit, AwaitHomeVisit, RecordVisitResult, AwaitCounselorDecision],
      nextSteps: [StepMovement.of(CloseWithdrawnApplication, undefined)],
    };
  }

  @rpc({ inputCodec: decisionCodec, outputCodec: stringCodec, lockAttributes: [statusAttribute.lock()] })
  public recordCounselorDecision(context: Context, input: CounselorDecision): RPCResult<DecisionOutcome> {
    const status = get(context);
    if (status === "withdrawn") return { output: "rejected-withdrawn" };
    if (isDecided(status)) return { output: "rejected-already-decided" };
    if (status !== "awaiting-counselor") return { output: "rejected-visit-not-passed" };
    statusAttribute.set(context, input.decision);
    counselorAttribute.set(context, input.counselor);
    counselorDecisions.publish(context, input);
    return { output: "recorded" };
  }
}
