/** VisaApplicationFlow: submit to the consulate, poll the security check, then take a pickup slot. */

import { setTimeout } from "node:timers/promises";

import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  StepMovement,
  Stream,
  Timer,
  Wait,
  deadEnd,
  forceFail,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeConsulatePortal, FakeNotificationService, SecurityCheckStatus } from "./consulate-portal.js";

/** The legal limit for one application; the controller starts the Flow with it. */
export const APPLICATION_DEADLINE_MS = 14 * 24 * 60 * 60_000;

// Keep STATUS_POLL_INTERVAL_MS + PORTAL_CALL_TIMEOUT_MS <= CHECK_HEARTBEAT_TIMEOUT_MS - 10s.
// The deadline watchdog's Timer enforces MAX_SECURITY_CHECK_WAIT_MS from submission.
const STATUS_POLL_INTERVAL_MS = 30_000;
const PORTAL_CALL_TIMEOUT_MS = 10_000;
const CHECK_HEARTBEAT_TIMEOUT_MS = 60_000;
const MAX_SECURITY_CHECK_WAIT_MS = 3 * 24 * 60 * 60_000;
const LOOKUP_RETRY_MAX_INTERVAL_MS = 10 * 60_000;

export const SUBMISSION_FAILED = "submission failed";
export const IN_SECURITY_CHECK = "in security check";
export const CHECK_OVERDUE = "check overdue";
export const REFUSED = "refused";
export const AWAITING_PICKUP_SLOT = "awaiting pickup slot";
export const PICKUP_SLOT_CHOSEN = "pickup slot chosen";
export const COMPLETED = "completed";
export const EXPIRED = "expired";
export const APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE = "ApplicationNotAwaitingPickupSlotError";

export interface VisaApplication {
  readonly applicationNumber: string;
  readonly traveler: string;
  readonly documents: readonly string[];
}

export interface PickupSlotChoice {
  readonly slotId: string;
}

export interface CheckStatusChange {
  readonly caseNumber: string;
  readonly status: SecurityCheckStatus;
}

/** Input of one polling call: the case and the check status already committed, if any. */
export interface CheckProgress {
  readonly caseNumber: string;
  readonly committedStatus?: SecurityCheckStatus;
}

export const visaApplication = new Attribute("visa-application", jsonCodec<VisaApplication>());
export const applicationStatus = new Attribute("application-status", stringCodec);
export const caseNumber = new Attribute("case-number", stringCodec);
export const checkStatus = new Attribute("check-status", stringCodec);
export const pickupSlot = new Attribute("pickup-slot", stringCodec);

export const pickupSlotChosen = new Channel("PickupSlotChosen", jsonCodec<PickupSlotChoice>());
// Published once the check is approved or refused, so the deadline watchdog stops waiting.
export const securityCheckFinished = new Channel("SecurityCheckFinished", voidCodec);

// Written only when the observed check status changes; check-status is the durable record.
export const checkStatusChanges = new Stream("CheckStatusChanges", jsonCodec<CheckStatusChange>(), 1 << 20);

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application to the consulate portal and store the case number."
class SubmitToConsulate implements Step<VisaApplication> {
  public constructor(private readonly portal: FakeConsulatePortal) {}

  public getStepType(): string {
    return "SubmitToConsulate";
  }

  public getStepOptions(): StepOptions {
    return {
      executeRetry: { initialIntervalMs: 5_000, backoffCoefficient: 2, maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailed),
    };
  }

  public async execute(context: Context, application: VisaApplication): Promise<StepDecision> {
    const submitted = await this.portal.submitApplication(
      `${context.flowId}-submit`,
      application.applicationNumber,
      AbortSignal.timeout(PORTAL_CALL_TIMEOUT_MS),
    );
    caseNumber.set(context, submitted);
    applicationStatus.set(context, IN_SECURITY_CHECK);
    // The watchdog holds the 3-day bound, so polling may return after every change.
    return goToMany(
      StepMovement.of(AwaitSecurityCheck, { caseNumber: submitted }),
      StepMovement.of(WatchSecurityCheckDeadline, submitted),
    );
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record that the portal refused all 5 submissions and notify staff."
class RecordSubmissionFailed implements Step<VisaApplication> {
  public constructor(private readonly notifications: FakeNotificationService) {}

  public getStepType(): string {
    return "RecordSubmissionFailed";
  }

  public execute(context: Context, application: VisaApplication): StepDecision {
    const failure = context.recoveryError;
    applicationStatus.set(context, SUBMISSION_FAILED);
    this.notifications.notifyStaff(
      `${context.flowId}-submission-failed`,
      `application ${application.applicationNumber} could not be submitted: ${failure?.detail ?? "unknown error"}`,
    );
    return forceFail(`submission of application ${application.applicationNumber} failed`);
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Look up the security check status until it differs from the committed status."
class AwaitSecurityCheck implements Step<CheckProgress> {
  public readonly inputCodec = jsonCodec<CheckProgress>({ typeName: "CheckProgress" });

  public constructor(private readonly portal: FakeConsulatePortal) {}

  public getStepType(): string {
    return "AwaitSecurityCheck";
  }

  public getStepOptions(): StepOptions {
    // Transient lookup errors retry until the watchdog's 3-day Timer decides; no lock is held.
    return {
      executeMethodTimeoutMs: MAX_SECURITY_CHECK_WAIT_MS,
      heartbeatTimeoutMs: CHECK_HEARTBEAT_TIMEOUT_MS,
      executeRetry: {
        initialIntervalMs: 10_000,
        backoffCoefficient: 2,
        maximumIntervalMs: LOOKUP_RETRY_MAX_INTERVAL_MS,
        maximumAttempts: 0,
        totalDurationMs: MAX_SECURITY_CHECK_WAIT_MS,
      },
    };
  }

  public async execute(context: AsyncContext, progress: CheckProgress): Promise<StepDecision> {
    // The checkpoint is the last streamed status. Resuming from the stored status can reduce repeated Stream messages after a retry.
    const streamedStatus = context.getLastHeartbeatValue<SecurityCheckStatus>() ?? progress.committedStatus;
    while (true) {
      const status = await this.portal.lookupCheckStatus(
        progress.caseNumber,
        AbortSignal.timeout(PORTAL_CALL_TIMEOUT_MS),
      );
      if (status !== progress.committedStatus) {
        if (status !== streamedStatus) {
          checkStatusChanges.write(context, { caseNumber: progress.caseNumber, status });
          await context.recordHeartbeat(status);
        }
        return goTo(RecordCheckStatus, { caseNumber: progress.caseNumber, status });
      }
      await context.recordHeartbeat(streamedStatus);
      await setTimeout(STATUS_POLL_INTERVAL_MS);
    }
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Commit the changed check status, then finish the check or keep polling."
class RecordCheckStatus implements Step<CheckStatusChange> {
  public readonly inputCodec = jsonCodec<CheckStatusChange>({ typeName: "CheckStatusChange" });

  public getStepType(): string {
    return "RecordCheckStatus";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [applicationStatus.lock()] };
  }

  public execute(context: Context, change: CheckStatusChange): StepDecision {
    if (applicationStatus.get(context) !== IN_SECURITY_CHECK) {
      // The watchdog already recorded the check as overdue.
      return deadEnd();
    }
    checkStatus.set(context, change.status);
    switch (change.status) {
      case "approved":
        applicationStatus.set(context, AWAITING_PICKUP_SLOT);
        securityCheckFinished.publish(context, undefined);
        return goTo(AwaitPickupSlot, change.caseNumber);
      case "refused":
        applicationStatus.set(context, REFUSED);
        securityCheckFinished.publish(context, undefined);
        return gracefulComplete(REFUSED);
      default:
        return goTo(AwaitSecurityCheck, { caseNumber: change.caseNumber, committedStatus: change.status });
    }
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Record the check as overdue and notify staff if it has not finished 3 days after submission."
class WatchSecurityCheckDeadline implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly notifications: FakeNotificationService) {}

  public getStepType(): string {
    return "WatchSecurityCheckDeadline";
  }

  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [applicationStatus.lock()] };
  }

  public waitFor(_context: Context, _consulateCaseNumber: string): Wait {
    return Wait.anyOf(Timer.byDuration(MAX_SECURITY_CHECK_WAIT_MS), securityCheckFinished.forOne());
  }

  public execute(context: Context, consulateCaseNumber: string): StepDecision {
    // A Timer that ties with a finished check finds the status already changed.
    if (!context.hasTimerFired() || applicationStatus.get(context) !== IN_SECURITY_CHECK) {
      return deadEnd();
    }
    applicationStatus.set(context, CHECK_OVERDUE);
    this.notifications.notifyStaff(
      `${context.flowId}-check-overdue`,
      `the security check of case ${consulateCaseNumber} did not finish within 3 days`,
    );
    return forceFail(`security check of case ${consulateCaseNumber} is overdue`);
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Wait for the traveler's pickup slot and complete the application."
class AwaitPickupSlot implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "AwaitPickupSlot";
  }

  public waitFor(_context: Context, _consulateCaseNumber: string): Wait {
    return Wait.until(pickupSlotChosen.forOne());
  }

  public execute(context: Context, _consulateCaseNumber: string): StepDecision {
    const choice = pickupSlotChosen.results(context)[0]!;
    pickupSlot.set(context, choice.slotId);
    applicationStatus.set(context, COMPLETED);
    return gracefulComplete(COMPLETED);
  }
}

class ApplicationNotAwaitingPickupSlotError extends Error {
  public constructor(status: string | undefined) {
    super(`the application is not waiting for a pickup slot (status: ${status ?? "none"})`);
    this.name = APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE;
  }
}

export class VisaApplicationFlow implements Flow<VisaApplication> {
  private readonly submitToConsulate: SubmitToConsulate;
  private readonly recordSubmissionFailed: RecordSubmissionFailed;
  private readonly awaitSecurityCheck: AwaitSecurityCheck;
  private readonly recordCheckStatus = new RecordCheckStatus();
  private readonly watchSecurityCheckDeadline: WatchSecurityCheckDeadline;
  private readonly awaitPickupSlot = new AwaitPickupSlot();

  public constructor(
    private readonly portal: FakeConsulatePortal,
    private readonly notifications: FakeNotificationService,
  ) {
    this.submitToConsulate = new SubmitToConsulate(portal);
    this.recordSubmissionFailed = new RecordSubmissionFailed(notifications);
    this.awaitSecurityCheck = new AwaitSecurityCheck(portal);
    this.watchSecurityCheckDeadline = new WatchSecurityCheckDeadline(notifications);
  }

  public getFlowType(): string {
    return "VisaApplicationFlow";
  }

  public getSteps(): StepList<VisaApplication> {
    return StepList.startStep(this.submitToConsulate).otherSteps(
      this.recordSubmissionFailed,
      this.awaitSecurityCheck,
      this.recordCheckStatus,
      this.watchSecurityCheckDeadline,
      this.awaitPickupSlot,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [visaApplication, applicationStatus, caseNumber, checkStatus, pickupSlot],
      channels: [pickupSlotChosen, securityCheckFinished],
      streams: [checkStatusChanges],
    };
  }

  @rpc({ lockAttributes: [applicationStatus.lock()] })
  public choosePickupSlot(context: Context, choice: PickupSlotChoice): void {
    const status = applicationStatus.get(context);
    if (status !== AWAITING_PICKUP_SLOT) {
      throw new ApplicationNotAwaitingPickupSlotError(status);
    }
    applicationStatus.set(context, PICKUP_SLOT_CHOSEN);
    pickupSlotChosen.publish(context, { slotId: choice.slotId.trim() });
  }

  /** The 14-day legal deadline: close as expired, withdraw any consulate case, tell the traveler. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const consulateCaseNumber = caseNumber.get(context);
    if (consulateCaseNumber !== undefined) {
      await this.portal.withdrawCase(
        `${context.flowId}-withdraw`,
        consulateCaseNumber,
        AbortSignal.timeout(PORTAL_CALL_TIMEOUT_MS),
      );
    }
    const application = visaApplication.get(context);
    if (application !== undefined) {
      this.notifications.notifyTraveler(
        `${context.flowId}-expired`,
        application.traveler,
        `application ${application.applicationNumber} expired after 14 days and was closed`,
      );
    }
    applicationStatus.set(context, EXPIRED);
    return forceFail("the application was not finished within 14 days");
  }
}
