import {
  Attribute, Channel, ExecuteFailure, StepList, Timer, Wait, deadEnd,
  doubleCodec, forceComplete, goTo, jsonCodec, rpc, stringCodec, voidCodec,
  withCancelingSteps,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import type { Application, CheckStatus, VisaServices } from "./services.js";

const dayMs = 24 * 60 * 60 * 1000;

export const visaTiming = {
  checkTimeoutMs: 3 * dayMs,
  applicationTimeoutMs: 14 * dayMs,
  pollIntervalMs: 60_000,
};

export interface VisaState {
  applicationNumber: string;
  status: "submitting" | "checking" | "submission failed" | "check overdue"
    | "refused" | "awaiting pickup" | "completed" | "expired";
  startedAt: number;
  expiresAt: number;
  caseNumber?: string;
  checkStatus?: CheckStatus;
  checkDeadline?: number;
  checkOverdueAt?: number;
  pickupSlot?: string;
  withdrawn?: boolean;
  travelerNotified?: boolean;
  withdrawalFailed?: boolean;
}

export const applicationState = new Attribute("application-state", jsonCodec<VisaState>());
export const stateRevision = new Attribute("state-revision", doubleCodec);
export const applicationDetails = new Attribute("application-details", jsonCodec<Application>());
const pickupSlots = new Channel("pickup-slots", stringCodec);

function state(context: Context): VisaState {
  const current = applicationState.get(context);
  if (!current) throw new Error("Visa application state is missing");
  return current;
}

function details(context: Context): Application {
  const application = applicationDetails.get(context);
  if (!application) throw new Error("Visa application details are missing");
  return application;
}

function update(context: Context, current: VisaState, changes: Partial<VisaState>): void {
  applicationState.set(context, { ...current, ...changes });
  stateRevision.set(context, stateRevision.get(context) + 1);
}

const stateLock = [applicationState.lock()];
const serviceOptions = { executeMethodTimeoutMs: 15_000, heartbeatTimeoutMs: 15_000 } as const;

export function isFinished(status: VisaState["status"]): boolean {
  return status === "completed" || status === "refused" || status === "submission failed";
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application with a stable portal reference and save the case number."
class SubmitApplication implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: VisaServices, private readonly checkTimeoutMs: number) {}

  getStepType(): string { return "SubmitApplication"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions,
      executeLockAttributes: stateLock,
      executeRetry: { maximumAttempts: 5, initialIntervalMs: 1000, maximumIntervalMs: 5000 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailure),
    };
  }

  async execute(context: AsyncContext, _input: void): Promise<StepDecision> {
    const current = state(context);
    if (Date.now() >= current.expiresAt) return deadEnd();
    const caseNumber = await this.services.submit(details(context), context.flowId, context.cancellationSignal);
    update(context, current, {
      status: "checking", caseNumber, checkStatus: "received",
      checkDeadline: Date.now() + this.checkTimeoutMs,
    });
    return goTo(PollSecurityCheck, 0);
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record submission failure after Dex exhausts the submission attempts."
class RecordSubmissionFailure implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RecordSubmissionFailure"; }

  getStepOptions(): StepOptions { return { executeLockAttributes: stateLock }; }

  execute(context: Context): StepDecision {
    const current = state(context);
    if (Date.now() >= current.expiresAt) return deadEnd();
    update(context, current, { status: "submission failed" });
    return goTo(NotifyStaff, "submission failed");
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Look up the portal status on a durable timer and escalate an overdue check."
class PollSecurityCheck implements Step<number> {
  readonly inputCodec = doubleCodec;

  constructor(private readonly pollIntervalMs: number, private readonly services: VisaServices) {}

  getStepType(): string { return "PollSecurityCheck"; }

  getStepOptions(): StepOptions {
    return { ...serviceOptions, executeLockAttributes: stateLock };
  }

  waitFor(context: Context, delayMs: number): Wait {
    const current = state(context);
    const deadline = current.checkOverdueAt === undefined ? current.checkDeadline! : current.expiresAt;
    const remainingMs = Math.max(0, Math.min(delayMs, deadline - Date.now()));
    const timerMs = Math.ceil(remainingMs / 1000) * 1000;
    return Wait.until(Timer.byDuration(timerMs, "security-check"));
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const current = state(context);
    const remainingMs = current.expiresAt - Date.now();
    if (remainingMs <= 0) return deadEnd();

    let checkStatus: CheckStatus | undefined;
    try {
      checkStatus = await this.services.check(current.caseNumber!, AbortSignal.any([
        context.cancellationSignal, AbortSignal.timeout(remainingMs),
      ]));
    } catch (error) {
      context.cancellationSignal.throwIfAborted();
      if (Date.now() < current.expiresAt) {
        console.warn("Security check lookup will be retried", context.flowId, error);
      }
    }

    const now = Date.now();
    if (now >= current.expiresAt) return deadEnd();
    if (checkStatus === "refused") {
      update(context, current, { status: "refused", checkStatus });
      return forceComplete("refused");
    }
    if (checkStatus === "approved") {
      update(context, current, { status: "awaiting pickup", checkStatus });
      return goTo(AwaitPickup, undefined);
    }
    if (current.checkOverdueAt === undefined && now >= current.checkDeadline!) {
      update(context, current, {
        status: "check overdue", checkStatus: checkStatus ?? current.checkStatus, checkOverdueAt: now,
      });
      return goTo(NotifyStaff, "check overdue");
    }
    if (checkStatus !== undefined && checkStatus !== current.checkStatus) {
      update(context, current, { checkStatus });
    }
    return goTo(PollSecurityCheck, this.pollIntervalMs);
  }
}

// dex:group group-id:staff group-label:"Staff notification"
// dex:explanation text:"Tell staff about submission failure or an overdue check."
class NotifyStaff implements Step<string> {
  readonly inputCodec = stringCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "NotifyStaff"; }

  getStepOptions(): StepOptions {
    return {
      ...serviceOptions,
      executeRetry: { maximumAttempts: 3, maximumIntervalMs: 5000 },
      executeFailure: ExecuteFailure.proceedTo(ResumeAfterStaffNotificationFailure),
    };
  }

  async execute(context: AsyncContext, reason: string): Promise<StepDecision> {
    const current = state(context);
    await this.services.notify(
      "staff", current.applicationNumber, `Application ${current.applicationNumber}: ${reason}.`,
      context.cancellationSignal, `${context.flowId}:staff:${reason.replaceAll(" ", "-")}`,
    );
    if (reason === "submission failed") return forceComplete(reason);
    return goTo(PollSecurityCheck, 0);
  }
}

// dex:group group-id:staff group-label:"Staff notification"
// dex:explanation text:"Keep overdue checks active even if staff notification exhausts its retries."
class ResumeAfterStaffNotificationFailure implements Step<string> {
  readonly inputCodec = stringCodec;

  getStepType(): string { return "ResumeAfterStaffNotificationFailure"; }

  execute(context: Context, reason: string): StepDecision {
    console.error("Staff notification exhausted retries", context.flowId, reason);
    if (reason === "submission failed") return forceComplete(reason);
    return goTo(PollSecurityCheck, 0);
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Record the first pickup slot submitted by the traveler and complete the application."
class AwaitPickup implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "AwaitPickup"; }

  getStepOptions(): StepOptions { return { executeLockAttributes: stateLock }; }

  waitFor(): Wait { return Wait.until(pickupSlots.forOne()); }

  execute(context: Context): StepDecision {
    const current = state(context);
    if (Date.now() >= current.expiresAt) return deadEnd();
    const [pickupSlot] = pickupSlots.results(context);
    if (pickupSlot === undefined) throw new Error("Pickup selection is missing");
    update(context, current, { status: "completed", pickupSlot });
    return forceComplete("completed");
  }
}

// dex:group group-id:expiry group-label:"Expiry"
// dex:explanation text:"Withdraw the consulate case after the application expires."
class WithdrawCase implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "WithdrawCase"; }

  getStepOptions(): StepOptions {
    return { ...serviceOptions, executeFailure: ExecuteFailure.proceedTo(RecordWithdrawalFailure) };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const current = state(context);
    await this.services.withdraw(current.caseNumber!, context.cancellationSignal);
    update(context, current, { withdrawn: true });
    return goTo(NotifyTraveler, undefined);
  }
}

// dex:group group-id:expiry group-label:"Expiry"
// dex:explanation text:"Record failed withdrawal and proceed with expiry notification."
class RecordWithdrawalFailure implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "RecordWithdrawalFailure"; }

  execute(context: Context): StepDecision {
    update(context, state(context), { withdrawalFailed: true });
    return goTo(NotifyTraveler, undefined);
  }
}

// dex:group group-id:expiry group-label:"Expiry"
// dex:explanation text:"Notify the traveler that the application expired."
class NotifyTraveler implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "NotifyTraveler"; }

  getStepOptions(): StepOptions { return serviceOptions; }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const current = state(context);
    await this.services.notify(
      "travelers", current.applicationNumber, `Application ${current.applicationNumber} expired.`,
      context.cancellationSignal, `${context.flowId}:traveler:expired`, details(context).traveler,
    );
    update(context, current, { travelerNotified: true });
    return forceComplete("expired");
  }
}

export class VisaApplicationFlow implements Flow<void> {
  private readonly submitApplication: SubmitApplication;
  private readonly recordSubmissionFailure = new RecordSubmissionFailure();
  private readonly pollSecurityCheck: PollSecurityCheck;
  private readonly notifyStaff: NotifyStaff;
  private readonly resumeAfterStaffNotificationFailure = new ResumeAfterStaffNotificationFailure();
  private readonly awaitPickup = new AwaitPickup();
  private readonly withdrawCase: WithdrawCase;
  private readonly recordWithdrawalFailure = new RecordWithdrawalFailure();
  private readonly notifyTraveler: NotifyTraveler;

  constructor(services: VisaServices, timing = visaTiming) {
    this.submitApplication = new SubmitApplication(services, timing.checkTimeoutMs);
    this.pollSecurityCheck = new PollSecurityCheck(timing.pollIntervalMs, services);
    this.notifyStaff = new NotifyStaff(services);
    this.withdrawCase = new WithdrawCase(services);
    this.notifyTraveler = new NotifyTraveler(services);
  }

  getFlowType(): string { return "VisaApplicationFlow"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.submitApplication).otherSteps(
      this.recordSubmissionFailure, this.pollSecurityCheck, this.notifyStaff,
      this.resumeAfterStaffNotificationFailure, this.awaitPickup, this.withdrawCase,
      this.recordWithdrawalFailure, this.notifyTraveler,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [applicationState, stateRevision, applicationDetails], channels: [pickupSlots] };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec })
  selectPickup(context: Context, slot: string): RPCResult<string> {
    const current = state(context);
    if (current.status === "completed" && current.pickupSlot === slot) return { output: "recorded" };
    if (current.status !== "awaiting pickup" || Date.now() >= current.expiresAt) {
      return { output: "pickup unavailable" };
    }
    pickupSlots.publish(context, slot);
    return { output: "accepted" };
  }

  handleTimeout(context: AsyncContext): StepDecision {
    const current = state(context);
    if (isFinished(current.status)) return deadEnd();

    update(context, current, { status: "expired" });
    if (current.caseNumber) {
      return withCancelingSteps(goTo(WithdrawCase, undefined),
        SubmitApplication, RecordSubmissionFailure, PollSecurityCheck,
        NotifyStaff, ResumeAfterStaffNotificationFailure, AwaitPickup);
    }
    return withCancelingSteps(goTo(NotifyTraveler, undefined),
      SubmitApplication, RecordSubmissionFailure, PollSecurityCheck,
      NotifyStaff, ResumeAfterStaffNotificationFailure, AwaitPickup);
  }
}
