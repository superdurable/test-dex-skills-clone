import {
  Attribute, Channel, ExecuteFailure, IndexType, Flow, StepList, StepRef, Timer, Wait,
  forceComplete, gracefulComplete, goTo, jsonCodec, rpc, stringCodec,
  type AsyncContext, type Context, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { Services } from "./services.js";

export interface VisaApplication {
  readonly applicationNumber: string;
  readonly traveler: string;
  readonly documents: readonly string[];
}

export interface CheckProgress {
  readonly round: number;
  /** Seconds of waiting accumulated by the poll Timers; measured with Dex time only. */
  readonly elapsedSec: number;
}

export const FLOW_LIMIT_MS = 14 * 24 * 60 * 60_000; // legal limit from the application start
export const CHECK_LIMIT_SEC = 3 * 24 * 60 * 60; // security check deadline
const MAX_POLL_SEC = 15 * 60;

export function pollIntervalSec(round: number): number {
  return Math.min(MAX_POLL_SEC, 30 * 2 ** Math.min(round, 10));
}

const applicationCodec = jsonCodec<VisaApplication>({
  typeName: "VisaApplication",
  decode: (v) => {
    const c = v as Partial<VisaApplication>;
    if (typeof c.applicationNumber !== "string" || typeof c.traveler !== "string") throw new TypeError("invalid VisaApplication");
    return { applicationNumber: c.applicationNumber, traveler: c.traveler, documents: Array.isArray(c.documents) ? c.documents : [] };
  },
});
const progressCodec = jsonCodec<CheckProgress>({
  typeName: "CheckProgress",
  decode: (v) => {
    const c = v as Partial<CheckProgress>;
    return { round: Number(c.round ?? 0), elapsedSec: Number(c.elapsedSec ?? 0) };
  },
});

// Overall: submitting | check in progress | awaiting pickup slot | pickup scheduled |
//          submission failed | check overdue | refused | expired
export const applicationStatus = new Attribute("application-status", stringCodec, { type: IndexType.KEYWORD, indexKey: "keyword1" }).plaintext();
// Consulate security check: received | in review | approved | refused ("" before submission)
export const checkStatus = new Attribute("check-status", stringCodec).plaintext();
export const caseNumber = new Attribute("case-number", stringCodec);
export const travelerName = new Attribute("traveler", stringCodec);
export const applicationNumberAttr = new Attribute("application-number", stringCodec);
export const pickupSlot = new Attribute("pickup-slot", stringCodec);
const pickupSlots = new Channel("pickup-slots", stringCodec);

export interface ApplicationView {
  readonly applicationNumber?: string;
  readonly traveler?: string;
  readonly status?: string;
  readonly checkStatus?: string;
  readonly caseNumber?: string;
  readonly pickupSlot?: string;
}

// dex:group group-id:submit group-label:"Submission"
// dex:explanation text:"Submits the application to the consulate portal, idempotently by application number."
class SubmitApplication implements Step<VisaApplication> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "SubmitApplication"; }
  public getStepOptions(): StepOptions {
    return {
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("SubmissionFailed")),
    };
  }
  public async execute(context: AsyncContext, app: VisaApplication): Promise<StepDecision> {
    const { case_number } = await this.services.submit({
      reference: `visa-${app.applicationNumber}`,
      application_number: app.applicationNumber,
      traveler: app.traveler,
      documents: [...app.documents],
    }, context.cancellationSignal);
    caseNumber.set(context, case_number);
    checkStatus.set(context, "received");
    applicationStatus.set(context, "check in progress");
    return goTo(new StepRef("CheckSecurity"), { round: 0, elapsedSec: 0 } satisfies CheckProgress);
  }
}

// dex:group group-id:submit group-label:"Submission"
// dex:explanation text:"Records that the portal kept refusing the submission and notifies staff."
class SubmissionFailed implements Step<VisaApplication> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "SubmissionFailed"; }
  public async execute(context: AsyncContext, app: VisaApplication): Promise<StepDecision> {
    applicationStatus.set(context, "submission failed");
    await this.services.notifyStaff(app.applicationNumber, "Visa application submission failed after 5 tries", context.cancellationSignal);
    return gracefulComplete("submission failed");
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Polls the consulate for the security check status on a durable Timer until it is final or overdue."
class CheckSecurity implements Step<CheckProgress> {
  public readonly inputCodec = progressCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "CheckSecurity"; }
  public waitFor(_context: Context, progress: CheckProgress): Wait {
    const remaining = Math.max(1, CHECK_LIMIT_SEC - progress.elapsedSec);
    return Wait.until(Timer.byDuration(Math.min(pollIntervalSec(progress.round), remaining) * 1000, "check-poll"));
  }
  public async execute(context: AsyncContext, progress: CheckProgress): Promise<StepDecision> {
    const app = applicationNumberAttr.get(context) ?? "";
    const status = await this.services.checkStatus(caseNumber.get(context)!, context.cancellationSignal);
    if (status !== checkStatus.get(context)) checkStatus.set(context, status);
    if (status === "approved") {
      applicationStatus.set(context, "awaiting pickup slot");
      return goTo(new StepRef("AwaitPickupSlot"), app);
    }
    if (status === "refused") {
      applicationStatus.set(context, "refused");
      return gracefulComplete("refused");
    }
    const elapsedSec = progress.elapsedSec + Math.min(pollIntervalSec(progress.round), Math.max(1, CHECK_LIMIT_SEC - progress.elapsedSec));
    if (elapsedSec >= CHECK_LIMIT_SEC) {
      applicationStatus.set(context, "check overdue");
      await this.services.notifyStaff(app, "Security check overdue (not finished within 3 days)", context.cancellationSignal);
      return gracefulComplete("check overdue");
    }
    return goTo(new StepRef("CheckSecurity"), { round: progress.round + 1, elapsedSec } satisfies CheckProgress);
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Waits for the traveler to pick a passport pickup slot, then finishes the application."
class AwaitPickupSlot implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitPickupSlot"; }
  public waitFor(_context: Context, _app: string): Wait { return Wait.until(pickupSlots.forOne()); }
  public execute(context: Context, _app: string): StepDecision {
    const [slot] = pickupSlots.results(context);
    pickupSlot.set(context, slot ?? "");
    applicationStatus.set(context, "pickup scheduled");
    return gracefulComplete("pickup scheduled");
  }
}

export class VisaApplicationFlow implements Flow<VisaApplication> {
  private readonly submit: SubmitApplication;
  private readonly failed: SubmissionFailed;
  private readonly check: CheckSecurity;
  private readonly pickup = new AwaitPickupSlot();

  public constructor(private readonly services: Services) {
    this.submit = new SubmitApplication(services);
    this.failed = new SubmissionFailed(services);
    this.check = new CheckSecurity(services);
  }
  public getFlowType(): string { return "VisaApplicationFlow"; }
  public getSteps(): StepList<VisaApplication> {
    return StepList.startStep(this.submit).otherSteps(this.failed, this.check, this.pickup);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicationStatus, checkStatus, caseNumber, travelerName, applicationNumberAttr, pickupSlot],
      channels: [pickupSlots],
    };
  }

  /** Legal 14-day limit: anything still going is closed as expired. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const app = applicationNumberAttr.get(context) ?? "";
    const traveler = travelerName.get(context) ?? "";
    const kase = caseNumber.get(context);
    applicationStatus.set(context, "expired");
    if (kase) await this.services.withdraw(kase, context.cancellationSignal);
    await this.services.notifyTraveler(app, traveler, "Your visa application expired after 14 days and the consulate case was withdrawn.", context.cancellationSignal);
    return forceComplete("expired");
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec })
  public selectPickupSlot(context: Context, slot: string): { output: string } {
    if (applicationStatus.get(context) !== "awaiting pickup slot") {
      throw new Error("pickup slot can only be chosen after the application is approved");
    }
    pickupSlots.publish(context, slot);
    return { output: "accepted" };
  }
}
