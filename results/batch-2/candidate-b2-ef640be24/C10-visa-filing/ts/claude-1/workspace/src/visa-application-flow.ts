import {
  Attribute,
  AsyncContext,
  Channel,
  Context,
  ExecuteFailure,
  Flow,
  PersistenceSchema,
  RPCResult,
  Step,
  StepDecision,
  StepList,
  StepOptions,
  Stream,
  Wait,
  booleanCodec,
  gracefulComplete,
  goTo,
  rpc,
  stringCodec,
  type Client,
} from "@superdurable/dex";
import type { ConsulatePortal, Notifier } from "./services.js";
import {
  applicationCodec,
  checkStateCodec,
  travelerCodec,
  type ApplicationStatus,
  type CheckState,
  type PortalCheckStatus,
} from "./types.js";

export interface Traveler {
  readonly name: string;
  readonly passportNumber: string;
  readonly email: string;
}

export interface VisaDocument {
  readonly type: string;
  readonly reference: string;
}

export interface VisaApplication {
  readonly applicationNumber: string;
  readonly traveler: Traveler;
  readonly documents: readonly VisaDocument[];
}

const DAY_MS = 24 * 60 * 60_000;
/** Law: every application is finished within 14 days of its start. */
export const APPLICATION_DEADLINE_MS = 14 * DAY_MS;
/** The consulate's security check must finish within 3 days. */
const SECURITY_CHECK_LIMIT_MS = 3 * DAY_MS;
const SUBMIT_MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 10_000;

export const applicationStatus = new Attribute("application-status", stringCodec);
export const caseNumber = new Attribute("case-number", stringCodec);
export const traveler = new Attribute("traveler", travelerCodec);
/** Current security-check status; the durable answer for anyone opening the screen later. */
export const checkState = new Attribute("check-state", checkStateCodec);
export const pickupSlot = new Attribute("pickup-slot", stringCodec);
const pickupSlotChoice = new Channel("pickup-slot-choice", stringCodec);
/** Each change of the check status, in order, for screens that are watching. */
export const checkStatusChanges = new Stream("check-status-changes", checkStateCodec, 1 << 20);

/** Set after bootstrap so a Step can call an RPC of its own Flow. */
export class ClientHolder {
  private current: { readonly client: Client; readonly flow: VisaApplicationFlow } | undefined;
  public set(client: Client, flow: VisaApplicationFlow): void {
    this.current = { client, flow };
  }
  public get(): { readonly client: Client; readonly flow: VisaApplicationFlow } {
    if (this.current === undefined) {
      throw new Error("Client is not ready");
    }
    return this.current;
  }
}

export interface VisaApplicationDependencies {
  readonly portal: ConsulatePortal;
  readonly notifier: Notifier;
  readonly clientHolder: ClientHolder;
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application to the consulate portal and keep the case number."
class SubmitApplication implements Step<VisaApplication> {
  public readonly inputCodec = applicationCodec;

  public constructor(private readonly deps: VisaApplicationDependencies) {}

  public getStepType(): string {
    return "SubmitApplication";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: SUBMIT_MAX_ATTEMPTS },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailed),
    };
  }

  public async execute(context: AsyncContext, application: VisaApplication): Promise<StepDecision> {
    applicationStatus.set(context, "submitting" satisfies ApplicationStatus);
    // The reference is ours and stable, so a retry is the same submission.
    const result = await this.deps.portal.submitApplication(
      `${context.flowId}:submit`,
      application,
      context.cancellationSignal,
    );
    caseNumber.set(context, result.caseNumber);
    applicationStatus.set(context, "security check" satisfies ApplicationStatus);
    return goTo(CheckSecurity, result.caseNumber);
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record that the portal refused the submission and notify staff."
class RecordSubmissionFailed implements Step<VisaApplication> {
  public readonly inputCodec = applicationCodec;

  public constructor(private readonly deps: VisaApplicationDependencies) {}

  public getStepType(): string {
    return "RecordSubmissionFailed";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: Context, application: VisaApplication): Promise<StepDecision> {
    applicationStatus.set(context, "submission failed" satisfies ApplicationStatus);
    await this.deps.notifier.notifyStaff(
      `${context.flowId}:submission-failed`,
      `Submission of ${application.applicationNumber} failed after ${SUBMIT_MAX_ATTEMPTS} tries: ${context.recoveryError?.detail ?? "unknown"}`,
    );
    return gracefulComplete("submission failed");
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Poll the consulate for the check status, publishing every change, until it is approved or refused."
class CheckSecurity implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly deps: VisaApplicationDependencies) {}

  public getStepType(): string {
    return "CheckSecurity";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SECURITY_CHECK_LIMIT_MS,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: SECURITY_CHECK_LIMIT_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordCheckOverdue),
    };
  }

  public async execute(context: AsyncContext, case_: string): Promise<StepDecision> {
    const { setTimeout: sleep } = await import("node:timers/promises");
    let reported = context.getLastHeartbeatValue<CheckState>(checkStateCodec);
    while (true) {
      let status: PortalCheckStatus | undefined;
      try {
        status = await this.deps.portal.lookupCheckStatus(case_, AbortSignal.timeout(LOOKUP_TIMEOUT_MS));
      } catch {
        // A failed lookup is not a check result; the 3-day limit bounds the loop.
        context.cancellationSignal.throwIfAborted();
      }
      if (status !== undefined && status !== reported?.status) {
        const change: CheckState = { seq: (reported?.seq ?? 0) + 1, status };
        // Durable current status first (idempotent by seq), then the live message.
        const { client, flow } = this.deps.clientHolder.get();
        await client.invokeRPC(flow.recordCheckState, context.flowId, change);
        checkStatusChanges.write(context, change);
        reported = change;
        await context.recordHeartbeat(reported, checkStateCodec);
        if (status === "approved") {
          applicationStatus.set(context, "awaiting pickup slot" satisfies ApplicationStatus);
          return goTo(AwaitPickupSlot, case_);
        }
        if (status === "refused") {
          return goTo(RecordRefused, case_);
        }
      } else {
        await context.recordHeartbeat(reported ?? null, checkStateCodec);
      }
      await sleep(POLL_INTERVAL_MS, undefined, { signal: context.cancellationSignal });
    }
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Record that the check did not finish in 3 days and notify staff."
class RecordCheckOverdue implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly deps: VisaApplicationDependencies) {}

  public getStepType(): string {
    return "RecordCheckOverdue";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5 } };
  }

  public async execute(context: Context, case_: string): Promise<StepDecision> {
    applicationStatus.set(context, "check overdue" satisfies ApplicationStatus);
    await this.deps.notifier.notifyStaff(`${context.flowId}:check-overdue`, `Security check for case ${case_} is overdue`);
    return gracefulComplete("check overdue");
  }
}

// dex:group group-id:security-check group-label:"Security check"
// dex:explanation text:"Record that the consulate refused the security check."
class RecordRefused implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecordRefused";
  }

  public execute(context: Context, _case: string): StepDecision {
    applicationStatus.set(context, "refused" satisfies ApplicationStatus);
    return gracefulComplete("refused");
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Wait for the traveler to pick a passport pickup slot, then finish the application."
class AwaitPickupSlot implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "AwaitPickupSlot";
  }

  // The 14-day Flow timeout is the only deadline; it ends the Flow, not this Step.
  public waitFor(_context: Context, _case: string): Wait {
    return Wait.until(pickupSlotChoice.forOne());
  }

  public execute(context: Context, _case: string): StepDecision {
    const [slot] = pickupSlotChoice.results(context);
    applicationStatus.set(context, "completed" satisfies ApplicationStatus);
    return gracefulComplete(slot ?? "");
  }
}

export class VisaApplicationFlow implements Flow<VisaApplication> {
  private readonly submitApplication: SubmitApplication;
  private readonly recordSubmissionFailed: RecordSubmissionFailed;
  private readonly checkSecurity: CheckSecurity;
  private readonly recordCheckOverdue: RecordCheckOverdue;
  private readonly recordRefused = new RecordRefused();
  private readonly awaitPickupSlot = new AwaitPickupSlot();

  public constructor(private readonly deps: VisaApplicationDependencies) {
    this.submitApplication = new SubmitApplication(deps);
    this.recordSubmissionFailed = new RecordSubmissionFailed(deps);
    this.checkSecurity = new CheckSecurity(deps);
    this.recordCheckOverdue = new RecordCheckOverdue(deps);
  }

  public getFlowType(): string {
    return "VisaApplicationFlow";
  }

  public getSteps(): StepList<VisaApplication> {
    return StepList.startStep(this.submitApplication).otherSteps(
      this.recordSubmissionFailed,
      this.checkSecurity,
      this.recordCheckOverdue,
      this.recordRefused,
      this.awaitPickupSlot,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicationStatus, caseNumber, traveler, checkState, pickupSlot],
      channels: [pickupSlotChoice],
      streams: [checkStatusChanges],
    };
  }

  /** 14 days after the start with anything still going: withdraw the case, notify, close as expired. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const reference = context.flowId;
    await this.deps.portal.withdrawCase(`${reference}:withdraw`, caseNumber.get(context), context.cancellationSignal);
    const who = traveler.get(context);
    if (who !== undefined) {
      await this.deps.notifier.notifyTraveler(`${reference}:expired`, who, "Your visa application expired and was withdrawn");
    }
    applicationStatus.set(context, "expired" satisfies ApplicationStatus);
    return gracefulComplete("expired");
  }

  /** Records a check status change durably. Ignores a change that is not newer. */
  @rpc({ inputCodec: checkStateCodec, outputCodec: booleanCodec, lockAttributes: [checkState.lock()] })
  public recordCheckState(context: Context, change: CheckState): RPCResult<boolean> {
    const current = checkState.get(context);
    if (current !== undefined && current.seq >= change.seq) {
      return { output: false };
    }
    checkState.set(context, change);
    return { output: true };
  }

  /** The traveler picks a passport pickup slot; only possible after approval, and only once. */
  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec, lockAttributes: [pickupSlot.lock()] })
  public choosePickupSlot(context: Context, slot: string): RPCResult<boolean> {
    if (applicationStatus.get(context) !== "awaiting pickup slot" || pickupSlot.get(context) !== undefined) {
      return { output: false };
    }
    pickupSlot.set(context, slot);
    pickupSlotChoice.publish(context, slot);
    return { output: true };
  }

  @rpc({ outputCodec: stringCodec })
  public getApplicationStatus(context: Context): RPCResult<string> {
    return { output: applicationStatus.get(context) ?? "submitting" };
  }
}
