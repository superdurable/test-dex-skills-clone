import {
  Attribute, Channel, ExecuteFailure, Timer, Wait, StepList, StepMovement, StepRef,
  deadEnd, forceComplete, goTo, goToMany, withCancelingSiblingSteps,
  declareRPCMethod, doubleCodec, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { Services } from "./services.js";

export interface VisaApplicationInput {
  readonly applicationNumber: string;
  readonly traveler: string;
  readonly documents: readonly string[];
}
interface CaseInput { readonly caseNumber: string }
interface PollInput { readonly caseNumber: string; readonly poll: number }
interface Applicant { readonly applicationNumber: string; readonly traveler: string }
export interface PickupResult { readonly accepted: boolean; readonly reason?: string }

export const DAY_MS = 24 * 60 * 60_000;
export const APPLICATION_DEADLINE_MS = 14 * DAY_MS;
export const CHECK_DEADLINE_MS = 3 * DAY_MS;
const MAX_POLL_INTERVAL_S = 60;

export const Status = {
  SUBMITTING: "submitting",
  SECURITY_CHECK: "security check",
  APPROVED: "approved",
  PICKUP_SCHEDULED: "pickup scheduled",
  REFUSED: "refused",
  SUBMISSION_FAILED: "submission failed",
  CHECK_OVERDUE: "check overdue",
  EXPIRED: "expired",
} as const;

// Overall application status (business state).
export const status = new Attribute("status", stringCodec);
// Latest security check status reported by the portal: received / in review / approved / refused.
export const checkStatus = new Attribute("check-status", stringCodec);
export const caseNumber = new Attribute("case-number", stringCodec);
export const pickupSlot = new Attribute("pickup-slot", stringCodec);
export const applicant = new Attribute("applicant", jsonCodec<Applicant>());
// Incremented on every visible change, so watchers can wait for "anything changed".
export const revision = new Attribute("revision", doubleCodec);
const pickupSlots = new Channel("pickup-slots", stringCodec);

const finished = (s: string | undefined) => s !== Status.SECURITY_CHECK && s !== Status.SUBMITTING;

function setStatus(context: Context, value: string): void {
  status.set(context, value);
  bump(context);
}
function bump(context: Context): void {
  revision.set(context, (revision.get(context) ?? 0) + 1);
}
const statusLock = [status.lock()];

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submits the application to the consulate portal, with the application number as the idempotency reference."
class SubmitApplication implements Step<VisaApplicationInput> {
  public readonly inputCodec = jsonCodec<VisaApplicationInput>();
  constructor(private readonly services: Services) {}
  public getStepType(): string { return "SubmitApplication"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      // "still refuses after 5 tries" -> 5 attempts in total.
      executeRetry: { maximumAttempts: 5, initialIntervalMs: 2_000, maximumIntervalMs: 30_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailed),
    };
  }
  public async execute(context: AsyncContext, input: VisaApplicationInput): Promise<StepDecision> {
    const reference = `visa-${input.applicationNumber}`;
    const number = await this.services.submitApplication(
      reference, input.applicationNumber, input.traveler, input.documents, context.cancellationSignal);
    caseNumber.set(context, number);
    checkStatus.set(context, "received");
    setStatus(context, Status.SECURITY_CHECK);
    // Parallel branches: poll the check, and a 3-day overdue watchdog.
    return goToMany(
      StepMovement.of(PollSecurityCheck, { caseNumber: number, poll: 0 }),
      StepMovement.of(WatchCheckDeadline, { caseNumber: number }),
    );
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Records that the portal refused the submission five times and notifies staff."
class RecordSubmissionFailed implements Step<VisaApplicationInput> {
  public readonly inputCodec = jsonCodec<VisaApplicationInput>();
  constructor(private readonly services: Services) {}
  public getStepType(): string { return "RecordSubmissionFailed"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 30_000 } };
  }
  public async execute(context: AsyncContext, input: VisaApplicationInput): Promise<StepDecision> {
    await this.services.notifyStaff(input.applicationNumber,
      `Submission failed: the consulate portal refused application ${input.applicationNumber} after 5 tries.`,
      context.cancellationSignal);
    setStatus(context, Status.SUBMISSION_FAILED);
    return forceComplete({ outcome: Status.SUBMISSION_FAILED });
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Looks up the security check status on a growing interval and routes on approved, refused, or still pending."
class PollSecurityCheck implements Step<PollInput> {
  public readonly inputCodec = jsonCodec<PollInput>();
  constructor(private readonly services: Services) {}
  public getStepType(): string { return "PollSecurityCheck"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      executeLockAttributes: statusLock,
      executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 60_000 },
    };
  }
  public waitFor(_context: Context, input: PollInput): Wait {
    const seconds = Math.min(MAX_POLL_INTERVAL_S, 2 ** input.poll);
    return Wait.until(Timer.byDuration(seconds * 1000, "poll-timer"));
  }
  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    if (finished(status.get(context))) return deadEnd();
    const current = await this.services.checkStatus(input.caseNumber, context.cancellationSignal);
    if (checkStatus.get(context) !== current) {
      checkStatus.set(context, current);
      bump(context);
    }
    if (current === "approved") {
      setStatus(context, Status.APPROVED);
      return withCancelingSiblingSteps(goTo(AwaitPickupSlot, input), WatchCheckDeadline);
    }
    if (current === "refused") {
      setStatus(context, Status.REFUSED);
      return forceComplete({ outcome: Status.REFUSED });
    }
    return goTo(PollSecurityCheck, { caseNumber: input.caseNumber, poll: input.poll + 1 });
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Waits 3 days for the check; if it is still unfinished, records check overdue and notifies staff."
class WatchCheckDeadline implements Step<CaseInput> {
  public readonly inputCodec = jsonCodec<CaseInput>();
  constructor(private readonly services: Services) {}
  public getStepType(): string { return "WatchCheckDeadline"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeLockAttributes: statusLock,
      executeRetry: { initialIntervalMs: 2_000, maximumIntervalMs: 60_000 } };
  }
  public waitFor(): Wait {
    return Wait.until(Timer.byDuration(CHECK_DEADLINE_MS, "check-overdue-timer"));
  }
  public async execute(context: AsyncContext): Promise<StepDecision> {
    if (finished(status.get(context))) return deadEnd();
    const who = applicant.get(context);
    await this.services.notifyStaff(who?.applicationNumber ?? context.flowId,
      "Security check overdue: not finished within 3 days.", context.cancellationSignal);
    setStatus(context, Status.CHECK_OVERDUE);
    return forceComplete({ outcome: Status.CHECK_OVERDUE });
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Waits for the traveler to pick a passport pickup slot, then finishes the application."
class AwaitPickupSlot implements Step<PollInput> {
  public readonly inputCodec = jsonCodec<PollInput>();
  public getStepType(): string { return "AwaitPickupSlot"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: statusLock }; }
  public waitFor(): Wait { return Wait.until(pickupSlots.forOne()); }
  public execute(context: Context): StepDecision {
    const [slot] = pickupSlots.results(context);
    pickupSlot.set(context, slot);
    setStatus(context, Status.PICKUP_SCHEDULED);
    return forceComplete({ outcome: Status.PICKUP_SCHEDULED, slot });
  }
}

export class VisaApplicationFlow implements Flow<VisaApplicationInput> {
  private readonly submit: SubmitApplication;
  private readonly submitFailed: RecordSubmissionFailed;
  private readonly poll: PollSecurityCheck;
  private readonly deadline: WatchCheckDeadline;
  private readonly pickup = new AwaitPickupSlot();

  constructor(private readonly services: Services) {
    this.submit = new SubmitApplication(services);
    this.submitFailed = new RecordSubmissionFailed(services);
    this.poll = new PollSecurityCheck(services);
    this.deadline = new WatchCheckDeadline(services);
  }

  public getFlowType(): string { return "VisaApplicationFlow"; }

  public getSteps(): StepList<VisaApplicationInput> {
    return StepList.startStep(this.submit).otherSteps(this.submitFailed, this.poll, this.deadline, this.pickup);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [status, checkStatus, caseNumber, pickupSlot, applicant, revision],
      channels: [pickupSlots],
    };
  }

  /** 14-day legal limit: close as expired, withdraw the consulate case, notify the traveler. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const who = applicant.get(context);
    const number = caseNumber.get(context);
    const appNo = who?.applicationNumber ?? context.flowId;
    if (number) await this.services.withdraw(number, context.cancellationSignal);
    await this.services.notifyTraveler(appNo, who?.traveler ?? "", 
      `Your visa application ${appNo} expired after 14 days without completion and the consulate case was withdrawn.`,
      context.cancellationSignal);
    setStatus(context, Status.EXPIRED);
    return forceComplete({ outcome: Status.EXPIRED });
  }

  public getApplication(context: Context): RPCResult<ApplicationView> {
    return { output: readView(context) };
  }

  public choosePickupSlot(context: Context, slot: string): RPCResult<PickupResult> {
    if (status.get(context) !== Status.APPROVED) {
      return { output: { accepted: false, reason: `application is ${status.get(context) ?? "not started"}, not approved` } };
    }
    if (pickupSlot.get(context) !== undefined) {
      return { output: { accepted: false, reason: "a pickup slot was already chosen" } };
    }
    pickupSlot.set(context, slot);
    bump(context);
    pickupSlots.publish(context, slot);
    return { output: { accepted: true } };
  }
}

export interface ApplicationView {
  readonly status?: string;
  readonly checkStatus?: string;
  readonly caseNumber?: string;
  readonly pickupSlot?: string;
  readonly revision: number;
}
function readView(context: Context): ApplicationView {
  return {
    status: status.get(context), checkStatus: checkStatus.get(context), caseNumber: caseNumber.get(context),
    pickupSlot: pickupSlot.get(context), revision: revision.get(context) ?? 0,
  };
}

declareRPCMethod(VisaApplicationFlow, "getApplication", {});
declareRPCMethod(VisaApplicationFlow, "choosePickupSlot", {
  inputCodec: stringCodec,
  isTransactional: true,
  lockAttributes: statusLock,
});
