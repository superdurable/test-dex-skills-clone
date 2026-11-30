import {
  Attribute, Channel, ExecuteFailure, FlowTimeoutPolicy, InitialAttribute, StepList, StepMovement,
  Timer, Wait, booleanCodec, deadEnd, goTo, goToMany, gracefulComplete, int64Codec, jsonCodec, rpc, stringCodec,
  voidCodec, withCancelingSteps,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type StartFlowOptions, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { parseApplication, parseCheckStatus, type CheckStatus, type VisaServices } from "./services.js";

export interface Application {
  readonly applicationNumber: string;
  readonly traveler: string;
  readonly documents: readonly string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const APPLICATION_LIMIT_MS = 14 * DAY_MS;
const CHECK_LIMIT_MS = 3 * DAY_MS;

type Phase = "submitting" | "submission failed" | "checking" | "check overdue" |
  "awaiting pickup" | "refused" | "completed" | "expired";

export interface ApplicationState {
  readonly status: Phase;
  readonly checkStatus?: CheckStatus;
  readonly checkDeadlineMs?: number;
  readonly checkOverdueAtMs?: number;
  readonly pickupSlot?: string;
}

type Applicant = Pick<Application, "applicationNumber" | "traveler">;
type StaffAlert = "submission failed" | "check overdue";

const applicationCodec = jsonCodec<Application>({ typeName: "Application", decode: parseApplication });
const checkStatusCodec = jsonCodec<CheckStatus>({ typeName: "SecurityCheckStatus", decode: parseCheckStatus });

export const applicant = new Attribute("applicant", jsonCodec<Applicant>({ typeName: "Applicant" }));
export const applicationState = new Attribute("application-state", jsonCodec<ApplicationState>({ typeName: "ApplicationState" }));
export const revision = new Attribute("state-revision", int64Codec).plaintext();
export const submittedCase = new Attribute("consulate-case", stringCodec);
const pickupSelected = new Channel("pickup-selected", stringCodec);

const stateLock = applicationState.lock();
const stateOptions: StepOptions = { executeLockAttributes: [stateLock] };
const ioOptions: StepOptions = { executeMethodTimeoutMs: 12_000 };

function updateState(context: Context, next: ApplicationState): void {
  applicationState.set(context, next);
  revision.set(context, revision.get(context) + 1n);
}

function cutoffReached(context: Context): boolean {
  return Date.now() >= context.flowStartedAt.getTime() + APPLICATION_LIMIT_MS;
}

function checking(state: ApplicationState): boolean {
  return state.status === "checking" || state.status === "check overdue";
}

export function isTerminal(state: ApplicationState): boolean {
  return ["submission failed", "refused", "completed", "expired"].includes(state.status);
}

export function visaStartOptions(application: Application): StartFlowOptions {
  return {
    timeoutMs: APPLICATION_LIMIT_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { lockAttributes: [stateLock] },
    attributes: [
      InitialAttribute.of(applicant, { applicationNumber: application.applicationNumber, traveler: application.traveler }),
      InitialAttribute.of(applicationState, { status: "submitting" }),
      InitialAttribute.of(revision, 0n),
    ],
  };
}

// dex:group group-id:submission group-label:"Consulate submission"
// dex:explanation text:"Submit with the same portal reference on every attempt."
class SubmitApplication implements Step<Application> {
  readonly inputCodec = applicationCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "SubmitApplication"; }

  getStepOptions(): StepOptions {
    return {
      ...ioOptions,
      executeLockAttributes: [submittedCase.lock()],
      executeRetry: { maximumAttempts: 5, initialIntervalMs: 1_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailure),
    };
  }

  async execute(context: AsyncContext, application: Application): Promise<StepDecision> {
    if (cutoffReached(context) || applicationState.get(context).status === "expired") return deadEnd();

    const caseNumber = await this.services.submit(application, context.flowId, context.cancellationSignal);
    submittedCase.set(context, caseNumber);
    return goTo(BeginSecurityCheck, undefined);
  }
}

// dex:group group-id:submission group-label:"Consulate submission"
// dex:explanation text:"Record exhausted submission attempts and request a staff alert."
class RecordSubmissionFailure implements Step<Application> {
  readonly inputCodec = applicationCodec;

  getStepType(): string { return "RecordSubmissionFailure"; }
  getStepOptions(): StepOptions { return stateOptions; }

  execute(context: Context): StepDecision {
    if (cutoffReached(context) || applicationState.get(context).status === "expired") return deadEnd();
    updateState(context, { status: "submission failed" });
    return goTo(NotifyStaff, "submission failed");
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Open the security check with independent polling and overdue tracking."
class BeginSecurityCheck implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "BeginSecurityCheck"; }
  getStepOptions(): StepOptions { return stateOptions; }

  execute(context: Context): StepDecision {
    if (cutoffReached(context) || applicationState.get(context).status === "expired") return deadEnd();
    updateState(context, {
      status: "checking",
      checkStatus: "received",
      checkDeadlineMs: context.firstAttemptAt.getTime() + CHECK_LIMIT_MS,
    });
    return goToMany(StepMovement.of(PollSecurityCheck, true), StepMovement.of(WatchCheckDeadline, undefined));
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Look up the consulate check after a durable polling interval."
class PollSecurityCheck implements Step<boolean> {
  readonly inputCodec = booleanCodec;

  constructor(private readonly services: VisaServices, private readonly intervalMs: number) {}

  getStepType(): string { return "PollSecurityCheck"; }

  getStepOptions(): StepOptions {
    return {
      ...ioOptions,
      executeRetry: { maximumAttempts: 3 },
      executeFailure: ExecuteFailure.proceedTo(ResumePolling),
    };
  }

  waitFor(_context: Context, immediate: boolean): Wait {
    return Wait.until(Timer.byDuration(immediate ? 0 : this.intervalMs, "poll"));
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    if (cutoffReached(context) || !checking(applicationState.get(context))) return deadEnd();
    const status = await this.services.check(submittedCase.get(context), context.cancellationSignal);
    return goTo(RecordCheckStatus, status);
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Resume polling at the normal interval after transient lookup failures."
class ResumePolling implements Step<boolean> {
  readonly inputCodec = booleanCodec;

  getStepType(): string { return "ResumePolling"; }

  execute(context: Context): StepDecision {
    if (cutoffReached(context) || !checking(applicationState.get(context))) return deadEnd();
    return goTo(PollSecurityCheck, false);
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Commit the latest check status and continue to pickup or refusal when resolved."
class RecordCheckStatus implements Step<CheckStatus> {
  readonly inputCodec = checkStatusCodec;

  getStepType(): string { return "RecordCheckStatus"; }
  getStepOptions(): StepOptions { return stateOptions; }

  execute(context: Context, checkStatus: CheckStatus): StepDecision {
    const state = applicationState.get(context);
    if (cutoffReached(context) || !checking(state)) return deadEnd();

    if (checkStatus === "received" || checkStatus === "in review") {
      if (state.checkStatus !== checkStatus) updateState(context, { ...state, checkStatus });
      return goTo(PollSecurityCheck, false);
    }

    const now = Date.now();
    if (state.status === "checking" && state.checkDeadlineMs !== undefined && now >= state.checkDeadlineMs) {
      updateState(context, { ...state, status: "check overdue", checkOverdueAtMs: now });
      return withCancelingSteps(
        goToMany(StepMovement.of(NotifyStaff, "check overdue"), StepMovement.of(RecordCheckStatus, checkStatus)),
        WatchCheckDeadline,
      );
    }

    updateState(context, { ...state, status: checkStatus === "approved" ? "awaiting pickup" : "refused", checkStatus });
    if (checkStatus === "refused") {
      return withCancelingSteps(gracefulComplete(), WatchCheckDeadline);
    }
    return withCancelingSteps(goTo(AwaitPickup, undefined), WatchCheckDeadline);
  }
}

// dex:group group-id:security group-label:"Security check"
// dex:explanation text:"Record an unresolved check at three days and request a staff alert."
class WatchCheckDeadline implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "WatchCheckDeadline"; }
  getStepOptions(): StepOptions { return stateOptions; }

  waitFor(context: Context): Wait {
    const remainingMs = (applicationState.get(context).checkDeadlineMs ?? Date.now()) - Date.now();
    return Wait.until(Timer.byDuration(Math.max(0, Math.ceil(remainingMs / 1_000) * 1_000), "check-deadline"));
  }

  execute(context: Context): StepDecision {
    const state = applicationState.get(context);
    if (cutoffReached(context) || state.status !== "checking") return deadEnd();
    updateState(context, { ...state, status: "check overdue", checkOverdueAtMs: Date.now() });
    return goTo(NotifyStaff, "check overdue");
  }
}

// dex:group group-id:notifications group-label:"Staff notifications"
// dex:explanation text:"Notify staff that submission failed or that the security check is overdue."
class NotifyStaff implements Step<StaffAlert> {
  readonly inputCodec = jsonCodec<StaffAlert>({ typeName: "StaffAlert" });

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "NotifyStaff"; }

  getStepOptions(): StepOptions {
    return { ...ioOptions, executeFailure: ExecuteFailure.proceedTo(RecordStaffDeliveryFailure) };
  }

  async execute(context: AsyncContext, alert: StaffAlert): Promise<StepDecision> {
    const { applicationNumber } = applicant.get(context);
    const message = alert === "check overdue"
      ? "Security check overdue after three days."
      : "Visa application submission failed after five attempts.";
    await this.services.notifyStaff(applicationNumber, message, `${context.flowId}:staff:${alert.replaceAll(" ", "-")}`, context.cancellationSignal);
    return alert === "submission failed" ? gracefulComplete() : deadEnd();
  }
}

// dex:group group-id:notifications group-label:"Staff notifications"
// dex:explanation text:"Log staff notification failures after delivery retries are exhausted."
class RecordStaffDeliveryFailure implements Step<StaffAlert> {
  readonly inputCodec = jsonCodec<StaffAlert>({ typeName: "StaffAlert" });

  getStepType(): string { return "RecordStaffDeliveryFailure"; }

  execute(context: Context, alert: StaffAlert): StepDecision {
    console.error("Staff notification exhausted retries", context.flowId, alert);
    return alert === "submission failed" ? gracefulComplete() : deadEnd();
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Wait for the traveler to choose a pickup slot, then finish the application."
class AwaitPickup implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "AwaitPickup"; }
  waitFor(): Wait { return Wait.until(pickupSelected.forOne()); }
  execute(): StepDecision { return gracefulComplete(); }
}

// dex:group group-id:expiry group-label:"Application expiry"
// dex:explanation text:"Withdraw the consulate case after any in-progress submission settles."
class WithdrawCase implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "WithdrawCase"; }

  getStepOptions(): StepOptions {
    return {
      ...ioOptions,
      executeLockAttributes: [submittedCase.lock()],
      executeFailure: ExecuteFailure.proceedTo(FinishApplication),
    };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const caseNumber = submittedCase.get(context);
    if (caseNumber) {
      await this.services.withdraw(caseNumber, `${context.flowId}:withdraw`, context.cancellationSignal);
    }
    return gracefulComplete();
  }
}

// dex:group group-id:expiry group-label:"Application expiry"
// dex:explanation text:"Tell the traveler their application expired."
class NotifyTraveler implements Step<void> {
  readonly inputCodec = voidCodec;

  constructor(private readonly services: VisaServices) {}

  getStepType(): string { return "NotifyTraveler"; }

  getStepOptions(): StepOptions {
    return { ...ioOptions, executeFailure: ExecuteFailure.proceedTo(FinishApplication) };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    await this.services.notifyTraveler(applicant.get(context), `${context.flowId}:traveler:expired`, context.cancellationSignal);
    return gracefulComplete();
  }
}

// dex:group group-id:completion group-label:"Application close"
// dex:explanation text:"Close the application and log any exhausted expiry cleanup retries."
class FinishApplication implements Step<void> {
  readonly inputCodec = voidCodec;

  getStepType(): string { return "FinishApplication"; }

  execute(context: Context): StepDecision {
    if (context.recoveryError) {
      console.error("Expiry cleanup exhausted retries", context.flowId, context.recoveryError.errorType);
    }
    return gracefulComplete();
  }
}

export class VisaApplicationFlow implements Flow<Application> {
  private readonly submit: SubmitApplication;
  private readonly beginCheck = new BeginSecurityCheck();
  private readonly poll: PollSecurityCheck;
  private readonly resumePoll = new ResumePolling();
  private readonly recordCheck = new RecordCheckStatus();
  private readonly checkDeadline = new WatchCheckDeadline();
  private readonly submissionFailure = new RecordSubmissionFailure();
  private readonly notifyStaff: NotifyStaff;
  private readonly staffDeliveryFailure = new RecordStaffDeliveryFailure();
  private readonly awaitPickup = new AwaitPickup();
  private readonly withdraw: WithdrawCase;
  private readonly notifyTraveler: NotifyTraveler;
  private readonly finish = new FinishApplication();

  constructor(services: VisaServices, pollIntervalMs: number) {
    this.submit = new SubmitApplication(services);
    this.poll = new PollSecurityCheck(services, pollIntervalMs);
    this.notifyStaff = new NotifyStaff(services);
    this.withdraw = new WithdrawCase(services);
    this.notifyTraveler = new NotifyTraveler(services);
  }

  getFlowType(): string { return "VisaApplicationFlow"; }

  getSteps(): StepList<Application> {
    return StepList.startStep(this.submit).otherSteps(
      this.beginCheck, this.poll, this.resumePoll, this.recordCheck, this.checkDeadline,
      this.submissionFailure, this.notifyStaff, this.staffDeliveryFailure,
      this.awaitPickup, this.withdraw, this.notifyTraveler, this.finish,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicant, applicationState, revision, submittedCase],
      channels: [pickupSelected],
    };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [stateLock] })
  selectPickup(context: Context, slot: string): RPCResult<string> {
    const state = applicationState.get(context);
    if (state.status === "completed" && state.pickupSlot === slot) return { output: "selected" };
    if (state.status !== "awaiting pickup" || cutoffReached(context)) return { output: "unavailable" };
    updateState(context, { ...state, status: "completed", pickupSlot: slot });
    pickupSelected.publish(context, slot);
    return { output: "selected" };
  }

  handleTimeout(context: AsyncContext): StepDecision {
    const state = applicationState.get(context);
    if (isTerminal(state)) return deadEnd();

    updateState(context, { ...state, status: "expired" });
    return withCancelingSteps(
      goToMany(StepMovement.of(WithdrawCase, undefined), StepMovement.of(NotifyTraveler, undefined)),
      BeginSecurityCheck, RecordSubmissionFailure, PollSecurityCheck, ResumePolling,
      RecordCheckStatus, WatchCheckDeadline, AwaitPickup,
    );
  }
}
