import {
  Attribute, Channel, ExecuteFailure, FlowTimeoutPolicy, InitialAttribute, StepList,
  StepMovement, Timer, Wait, booleanCodec, deadEnd, declareRPCMethod, doubleCodec,
  goTo, goToMany, gracefulComplete, jsonCodec, stringCodec, voidCodec, withCancelingSteps,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, StartFlowOptions,
  Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { ServiceError, VisaServices } from "./services.js";
import type { CheckStatus, VisaApplicationInput } from "./services.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const APPLICATION_LIMIT_MS = 14 * DAY_MS;
const CHECK_LIMIT_MS = 3 * DAY_MS;

type StaffAlert = "submission failed" | "check overdue";
interface StaffNotice { alert: StaffAlert }
type ApplicationStatus =
  | "submitting"
  | "checking"
  | StaffAlert
  | "awaiting pickup slot"
  | "refused"
  | "completed"
  | "expired";

export interface ApplicationState {
  application_number: string;
  status: ApplicationStatus;
  case_number: string | null;
  check_status: CheckStatus | null;
  check_due_at: string | null;
  check_overdue_at: string | null;
  pickup_slot: string | null;
}

const application = new Attribute("application", jsonCodec<VisaApplicationInput>());
export const applicationState = new Attribute("application-state", jsonCodec<ApplicationState>());
export const applicationRevision = new Attribute("application-revision", doubleCodec).plaintext();
const pickupChosen = new Channel("pickup-chosen", stringCodec);
const staffNoticeCodec = jsonCodec<StaffNotice>();
const stateLock = applicationState.lock();
const effectOptions: StepOptions = {
  executeMethodTimeoutMs: 10_000,
  executeRetry: { totalDurationMs: DAY_MS },
};

function required<T>(value: T | undefined | null, field: string): T {
  if (value == null) throw new Error(`Missing ${field}`);
  return value;
}

function state(context: Context): ApplicationState {
  return required(applicationState.get(context), "application state");
}

function update(context: Context, change: Partial<ApplicationState>) {
  applicationState.set(context, { ...state(context), ...change });
  applicationRevision.set(context, required(applicationRevision.get(context), "application revision") + 1);
}

function reachedApplicationDeadline(context: Context): boolean {
  return Date.now() >= context.flowStartedAt.getTime() + APPLICATION_LIMIT_MS;
}

export function isTerminal(status: ApplicationStatus): boolean {
  return status === "completed" || status === "refused" || status === "expired" || status === "submission failed";
}

export function visaStartOptions(input: VisaApplicationInput, requestId: string): StartFlowOptions {
  const initial: ApplicationState = {
    application_number: input.application_number,
    status: "submitting",
    case_number: null,
    check_status: null,
    check_due_at: null,
    check_overdue_at: null,
    pickup_slot: null,
  };
  return {
    attributes: [
      InitialAttribute.of(application, input),
      InitialAttribute.of(applicationState, initial),
      InitialAttribute.of(applicationRevision, 0),
    ],
    requestId,
    ignoreAlreadyStarted: true,
    timeoutMs: APPLICATION_LIMIT_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { lockAttributes: [stateLock] },
  };
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application with its stable reference and record the returned case number."
class SubmitApplication implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly services: VisaServices) {}

  getStepType() { return "SubmitApplication"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 2 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailure),
      executeLockAttributes: [stateLock],
    };
  }

  async execute(context: AsyncContext, _input: void): Promise<StepDecision> {
    if (reachedApplicationDeadline(context)) return deadEnd();
    const input = required(application.get(context), "application");
    const caseNumber = await this.services.submit(input, context.flowId, context.cancellationSignal);
    update(context, {
      case_number: caseNumber,
      status: "checking",
      check_status: "received",
      check_due_at: new Date(Date.now() + CHECK_LIMIT_MS).toISOString(),
    });
    if (reachedApplicationDeadline(context)) return deadEnd();
    return goToMany(StepMovement.of(PollSecurityCheck, true), StepMovement.of(CheckDeadline, undefined));
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record that submission failed after the permitted attempts and start the staff notice."
class RecordSubmissionFailure implements Step<void> {
  getStepType() { return "RecordSubmissionFailure"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [stateLock] };
  }

  execute(context: Context): StepDecision {
    if (reachedApplicationDeadline(context)) return deadEnd();
    update(context, { status: "submission failed" });
    return goTo(NotifyStaff, { alert: "submission failed" });
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Read the current portal status and continue polling until the consulate reaches a decision."
class PollSecurityCheck implements Step<boolean> {
  readonly inputCodec = booleanCodec;
  constructor(private readonly services: VisaServices, private readonly intervalMs: number) {}

  getStepType() { return "PollSecurityCheck"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 10_000,
      executeRetry: { maximumAttempts: 2, totalDurationMs: 20_000 },
      executeFailure: ExecuteFailure.proceedTo(ResumeSecurityPolling),
      executeLockAttributes: [stateLock],
    };
  }

  waitFor(_context: Context, immediate: boolean): Wait {
    return Wait.until(Timer.byDuration(immediate ? 0 : this.intervalMs, "next-status-lookup"));
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    if (reachedApplicationDeadline(context)) return deadEnd();
    const current = state(context);
    const caseNumber = required(current.case_number, "consulate case number");
    let status: CheckStatus;
    try {
      status = await this.services.check(caseNumber, context.cancellationSignal);
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      console.warn(`Status lookup failed for ${context.flowId}: ${error.message}`);
      return goTo(PollSecurityCheck, false);
    }
    if (reachedApplicationDeadline(context)) return deadEnd();

    const dueAt = Date.parse(required(current.check_due_at, "check deadline"));
    if (current.check_overdue_at === null && Date.now() >= dueAt) {
      // Let the deadline Step record the overdue outcome before observing a later result.
      return goTo(PollSecurityCheck, false);
    }
    if (status === "approved") {
      update(context, { check_status: status, status: "awaiting pickup slot" });
      return withCancelingSteps(goTo(AwaitPickupSlot, undefined), CheckDeadline);
    }
    if (status === "refused") {
      update(context, { check_status: status, status: "refused" });
      return withCancelingSteps(gracefulComplete(), CheckDeadline);
    }
    if (status !== current.check_status) update(context, { check_status: status });
    return goTo(PollSecurityCheck, false);
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Resume scheduled lookups when a polling task exhausts its execution retries."
class ResumeSecurityPolling implements Step<boolean> {
  readonly inputCodec = booleanCodec;

  getStepType() { return "ResumeSecurityPolling"; }

  execute(): StepDecision {
    return goTo(PollSecurityCheck, false);
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Mark a still-pending security check overdue after three days and start the staff notice."
class CheckDeadline implements Step<void> {
  getStepType() { return "CheckDeadline"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [stateLock] };
  }

  waitFor(context: Context): Wait {
    const dueAt = Date.parse(required(state(context).check_due_at, "check deadline"));
    return Wait.until(Timer.byDuration(Math.max(0, Math.ceil((dueAt - Date.now()) / 1_000)) * 1_000, "security-check-deadline"));
  }

  execute(context: Context): StepDecision {
    if (reachedApplicationDeadline(context) || state(context).status !== "checking") return deadEnd();
    update(context, { status: "check overdue", check_overdue_at: new Date().toISOString() });
    return goTo(NotifyStaff, { alert: "check overdue" });
  }
}

// dex:group group-id:notifications group-label:"Staff notifications"
// dex:explanation text:"Notify staff of a failed submission or an overdue security check."
class NotifyStaff implements Step<StaffNotice> {
  readonly inputCodec = staffNoticeCodec;
  constructor(private readonly services: VisaServices) {}

  getStepType() { return "NotifyStaff"; }
  getStepOptions(): StepOptions {
    return { ...effectOptions, executeFailure: ExecuteFailure.proceedTo(RecordStaffNoticeFailure) };
  }

  async execute(context: AsyncContext, { alert }: StaffNotice): Promise<StepDecision> {
    const message = alert === "submission failed"
      ? "Submission failed after five attempts. Review the application."
      : "Security check overdue. The consulate has not returned a decision within three days.";
    await this.services.notifyStaff(
      state(context).application_number, message, `${context.flowId}:${alert.replaceAll(" ", "-")}`,
      context.cancellationSignal,
    );
    if (alert === "submission failed") return gracefulComplete();
    return deadEnd();
  }
}

// dex:group group-id:notifications group-label:"Staff notifications"
// dex:explanation text:"Record exhausted staff notification retries without interrupting the security check."
class RecordStaffNoticeFailure implements Step<StaffNotice> {
  readonly inputCodec = staffNoticeCodec;

  getStepType() { return "RecordStaffNoticeFailure"; }

  execute(context: Context, { alert }: StaffNotice): StepDecision {
    console.error(`Staff notification retries exhausted for ${context.flowId}: ${alert}`);
    if (alert === "submission failed") return gracefulComplete();
    return deadEnd();
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Wait for the traveler to choose a passport pickup slot."
class AwaitPickupSlot implements Step<void> {
  getStepType() { return "AwaitPickupSlot"; }

  waitFor(): Wait {
    return Wait.until(pickupChosen.forOne());
  }

  execute(): StepDecision {
    return gracefulComplete();
  }
}

// dex:group group-id:withdraw group-label:"Consulate withdrawal"
// dex:explanation text:"Withdraw the expired application if the portal assigned it a case number."
class WithdrawExpiredCase implements Step<void> {
  constructor(private readonly services: VisaServices) {}

  getStepType() { return "WithdrawExpiredCase"; }
  getStepOptions() { return effectOptions; }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const caseNumber = state(context).case_number;
    if (caseNumber !== null) {
      await this.services.withdraw(caseNumber, `${context.flowId}:withdrawal`, context.cancellationSignal);
    }
    return gracefulComplete();
  }
}

// dex:group group-id:expiration-notice group-label:"Traveler notification"
// dex:explanation text:"Notify the traveler that their application expired."
class NotifyExpiredTraveler implements Step<void> {
  constructor(private readonly services: VisaServices) {}

  getStepType() { return "NotifyExpiredTraveler"; }
  getStepOptions() { return effectOptions; }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const input = required(application.get(context), "application");
    await this.services.notifyTraveler(input, "Your visa application expired after 14 days.",
      `${context.flowId}:expiration`, context.cancellationSignal);
    return gracefulComplete();
  }
}

export type PickupResult = "accepted" | "closed" | "not approved" | "already chosen" | "invalid slot";

export class VisaApplication implements Flow {
  private readonly submitApplication: SubmitApplication;
  private readonly pollSecurityCheck: PollSecurityCheck;
  private readonly resumeSecurityPolling = new ResumeSecurityPolling();
  private readonly checkDeadline = new CheckDeadline();
  private readonly recordSubmissionFailure = new RecordSubmissionFailure();
  private readonly notifyStaff: NotifyStaff;
  private readonly recordStaffNoticeFailure = new RecordStaffNoticeFailure();
  private readonly awaitPickupSlot = new AwaitPickupSlot();
  private readonly withdrawExpiredCase: WithdrawExpiredCase;
  private readonly notifyExpiredTraveler: NotifyExpiredTraveler;

  constructor(services: VisaServices, pollIntervalMs: number) {
    this.submitApplication = new SubmitApplication(services);
    this.pollSecurityCheck = new PollSecurityCheck(services, pollIntervalMs);
    this.notifyStaff = new NotifyStaff(services);
    this.withdrawExpiredCase = new WithdrawExpiredCase(services);
    this.notifyExpiredTraveler = new NotifyExpiredTraveler(services);
  }

  getFlowType() { return "VisaApplication"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.submitApplication).otherSteps(
      this.recordSubmissionFailure, this.pollSecurityCheck, this.resumeSecurityPolling,
      this.checkDeadline, this.notifyStaff, this.recordStaffNoticeFailure,
      this.awaitPickupSlot, this.withdrawExpiredCase, this.notifyExpiredTraveler,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [application, applicationState, applicationRevision], channels: [pickupChosen] };
  }

  handleTimeout(context: AsyncContext): StepDecision {
    if (isTerminal(state(context).status)) return deadEnd();
    update(context, { status: "expired" });
    return withCancelingSteps(
      goToMany(StepMovement.of(WithdrawExpiredCase, undefined), StepMovement.of(NotifyExpiredTraveler, undefined)),
      SubmitApplication, RecordSubmissionFailure, PollSecurityCheck, ResumeSecurityPolling,
      CheckDeadline, AwaitPickupSlot,
    );
  }

  choosePickupSlot(context: Context, slot: string): RPCResult<PickupResult> {
    if (!slot.trim() || slot.length > 256) return { output: "invalid slot" };
    const current = state(context);
    if (current.status === "completed") {
      return { output: current.pickup_slot === slot ? "accepted" : "already chosen" };
    }
    if (isTerminal(current.status) || reachedApplicationDeadline(context)) return { output: "closed" };
    if (current.status !== "awaiting pickup slot") return { output: "not approved" };

    update(context, { status: "completed", pickup_slot: slot });
    pickupChosen.publish(context, slot);
    return { output: "accepted" };
  }
}

declareRPCMethod(VisaApplication, "choosePickupSlot", {
  inputCodec: stringCodec,
  outputCodec: stringCodec,
  lockAttributes: [stateLock],
});
