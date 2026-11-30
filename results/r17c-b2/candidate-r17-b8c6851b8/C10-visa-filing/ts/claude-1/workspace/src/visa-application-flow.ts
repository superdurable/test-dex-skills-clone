import {
  Attribute, Channel, ExecuteFailure, Timer, Wait, StepList, StepRef, gracefulComplete, forceComplete, goTo,
  jsonCodec, stringCodec, voidCodec, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { ApplicationInput, Services } from "./services.js";

export const FLOW_TYPE = "VisaApplicationFlow";
// 14 days by law; the environment override exists only so the expiry path can be tested quickly.
export const FLOW_DEADLINE_MS = Number(process.env.VISA_FLOW_DEADLINE_MS ?? 14 * 24 * 3600_000);
const CHECK_DEADLINE_MS = 3 * 24 * 3600_000;
const POLL_INITIAL_MS = 5_000;
const POLL_MAX_MS = 10 * 60_000;

export function flowIdFor(applicationNumber: string): string {
  return `visa-application-${applicationNumber}`;
}
/** Stable portal reference: the same for every retry and for timeout reconciliation. */
const referenceFor = (flowId: string) => `${flowId}:submission`;

// Overall phase of the application.
export const phase = new Attribute("phase", stringCodec);
// Latest known consulate check status: received | in review | approved | refused ("" before submission).
export const checkStatus = new Attribute("check-status", stringCodec);
export const caseNumber = new Attribute("case-number", stringCodec);
export const traveler = new Attribute("traveler", stringCodec);
export const applicationNumber = new Attribute("application-number", stringCodec);
export const pickupSlot = new Attribute("pickup-slot", stringCodec);
const slotChoices = new Channel("pickup-slot-choices", stringCodec);

export const Phase = {
  SUBMITTING: "submitting",
  SUBMISSION_FAILED: "submission failed",
  CHECK_IN_PROGRESS: "security check in progress",
  CHECK_OVERDUE: "check overdue",
  CHECK_REFUSED: "refused",
  AWAITING_SLOT: "awaiting pickup slot",
  COMPLETED: "completed",
  EXPIRED: "expired",
} as const;

interface PollInput { readonly caseNumber: string; readonly deadlineMs: number; readonly pollIntervalMs: number }
const applicationCodec = jsonCodec<ApplicationInput>({
  typeName: "ApplicationInput",
  decode: (v) => v as ApplicationInput,
});
const pollCodec = jsonCodec<PollInput>({ typeName: "PollInput", decode: (v) => v as PollInput });

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submits the application to the consulate portal under a stable reference, with up to 5 tries."
class SubmitApplication implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "SubmitApplication"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailed),
    };
  }
  public async execute(context: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    const reference = referenceFor(context.flowId);
    const number = await this.services.submit(reference, input, context.cancellationSignal);
    caseNumber.set(context, number);
    checkStatus.set(context, "received");
    phase.set(context, Phase.CHECK_IN_PROGRESS);
    return goTo(new StepRef("PollSecurityCheck"), {
      caseNumber: number,
      deadlineMs: Date.now() + CHECK_DEADLINE_MS,
      pollIntervalMs: POLL_INITIAL_MS,
    } satisfies PollInput);
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Records the failed submission and notifies staff."
class RecordSubmissionFailed implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "RecordSubmissionFailed"; }
  public async execute(context: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    await this.services.notifyStaff(input.applicationNumber,
      `Submission of application ${input.applicationNumber} failed after 5 tries: ${context.recoveryError?.detail ?? "refused"}`,
      context.cancellationSignal);
    phase.set(context, Phase.SUBMISSION_FAILED);
    return gracefulComplete(Phase.SUBMISSION_FAILED);
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Looks up the consulate check status on a timer until it is final or 3 days have passed."
class PollSecurityCheck implements Step<PollInput> {
  public readonly inputCodec = pollCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "PollSecurityCheck"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000 };
  }
  public waitFor(_context: Context, input: PollInput): Wait {
    // The first poll happens after the short initial interval; later polls back off.
    const remaining = Math.max(1_000, input.deadlineMs - Date.now());
    const delay = Math.min(input.pollIntervalMs, remaining);
    return Wait.until(Timer.byDuration(Math.ceil(delay / 1000) * 1000, "check-poll"));
  }
  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    const status = await this.services.checkStatus(input.caseNumber, context.cancellationSignal);
    checkStatus.set(context, status);
    if (status === "approved") {
      phase.set(context, Phase.AWAITING_SLOT);
      return goTo(new StepRef("AwaitPickupSlot"), input.caseNumber);
    }
    if (status === "refused") {
      phase.set(context, Phase.CHECK_REFUSED);
      return gracefulComplete(Phase.CHECK_REFUSED);
    }
    if (Date.now() >= input.deadlineMs) {
      return goTo(new StepRef("RecordCheckOverdue"), input.caseNumber);
    }
    return goTo(new StepRef("PollSecurityCheck"), {
      ...input,
      pollIntervalMs: Math.min(input.pollIntervalMs * 2, POLL_MAX_MS),
    } satisfies PollInput);
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Records that the check did not finish within 3 days and notifies staff."
class RecordCheckOverdue implements Step<string> {
  public readonly inputCodec = stringCodec;
  public constructor(private readonly services: Services) {}
  public getStepType(): string { return "RecordCheckOverdue"; }
  public async execute(context: AsyncContext, caseNo: string): Promise<StepDecision> {
    await this.services.notifyStaff(applicationNumber.get(context) ?? "",
      `Security check for case ${caseNo} is overdue (not finished within 3 days)`, context.cancellationSignal);
    phase.set(context, Phase.CHECK_OVERDUE);
    return gracefulComplete(Phase.CHECK_OVERDUE);
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Waits for the traveler to choose a passport pickup slot."
class AwaitPickupSlot implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitPickupSlot"; }
  public waitFor(_context: Context, _caseNo: string): Wait {
    return Wait.until(slotChoices.forOne());
  }
  public execute(context: Context, _caseNo: string): StepDecision {
    const [slot] = slotChoices.results(context);
    pickupSlot.set(context, slot);
    phase.set(context, Phase.COMPLETED);
    return gracefulComplete(slot);
  }
}

export class VisaApplicationFlow implements Flow<ApplicationInput> {
  private readonly submit: SubmitApplication;
  private readonly submissionFailed: RecordSubmissionFailed;
  private readonly poll: PollSecurityCheck;
  private readonly overdue: RecordCheckOverdue;
  private readonly pickup = new AwaitPickupSlot();

  public constructor(private readonly services: Services) {
    this.submit = new SubmitApplication(services);
    this.submissionFailed = new RecordSubmissionFailed(services);
    this.poll = new PollSecurityCheck(services);
    this.overdue = new RecordCheckOverdue(services);
  }

  public getFlowType(): string { return FLOW_TYPE; }

  public getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.submit).otherSteps(
      this.submissionFailed, this.poll, this.overdue, this.pickup);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [phase, checkStatus, caseNumber, traveler, applicationNumber, pickupSlot],
      channels: [slotChoices],
    };
  }

  /** Legal 14-day limit reached: withdraw the case, notify the traveler, close as expired. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const appNo = applicationNumber.get(context) ?? "";
    const who = traveler.get(context) ?? "";
    let caseNo = caseNumber.get(context);
    if (!caseNo && phase.get(context) === Phase.SUBMITTING) {
      // The submission may have been accepted without being recorded; the reference is idempotent.
      caseNo = await this.services.submit(referenceFor(context.flowId),
        { applicationNumber: appNo, traveler: who, documents: [] }, context.cancellationSignal);
    }
    if (caseNo) await this.services.withdraw(caseNo, context.cancellationSignal);
    await this.services.notifyTraveler(appNo, who,
      `Your visa application ${appNo} expired after 14 days and has been withdrawn.`, context.cancellationSignal);
    phase.set(context, Phase.EXPIRED);
    return forceComplete(Phase.EXPIRED);
  }

  @rpc({ inputCodec: stringCodec, outputCodec: jsonCodec<{ accepted: boolean; reason?: string }>(), lockAttributes: [pickupSlot.lock()] })
  public choosePickupSlot(context: Context, slot: string): RPCResult<{ accepted: boolean; reason?: string }> {
    if (phase.get(context) !== Phase.AWAITING_SLOT) {
      return { output: { accepted: false, reason: `application is not awaiting a pickup slot (phase: ${phase.get(context) ?? "unknown"})` } };
    }
    if (pickupSlot.get(context)) {
      return { output: { accepted: false, reason: "a pickup slot was already chosen" } };
    }
    pickupSlot.set(context, slot);
    slotChoices.publish(context, slot);
    return { output: { accepted: true } };
  }
}
