import { setTimeout as sleep } from "node:timers/promises";
import {
  Action,
  Attribute,
  AttributeMatch,
  Channel,
  ExecuteFailure,
  FlowTimeoutHandlerFailure,
  Stream,
  StepList,
  Timer,
  Wait,
  booleanCodec,
  forceComplete,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  StepMovement,
  whenAttributeMatches,
  withCancelingSteps,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
  type FlowTimeoutHandlerOptions,
} from "@superdurable/dex";
import type { PortalStatus, Services } from "./services.js";

const SECURITY_CHECK_LIMIT_MS = 3 * 24 * 60 * 60_000; // 3 days
export const APPLICATION_LIMIT_MS = 14 * 24 * 60 * 60_000; // 14 days, by law
const POLLS_PER_SLICE = 120;

export interface ApplicationInput {
  readonly applicationNumber: string;
  readonly traveler: { readonly name: string; readonly email: string };
  readonly documents: readonly { readonly name: string; readonly uri: string }[];
}

export interface CheckPollInput {
  readonly caseNumber: string;
  /** Last status already recorded; the poll returns when the portal reports a different one. */
  readonly knownStatus: string;
}

export interface PickupSlotInput {
  readonly slot: string;
}

const applicationCodec = jsonCodec<ApplicationInput>({
  typeName: "ApplicationInput",
  decode: (value) => {
    const v = value as Partial<ApplicationInput>;
    if (typeof v.applicationNumber !== "string" || !v.applicationNumber || typeof v.traveler?.email !== "string" ||
      typeof v.traveler?.name !== "string" || !Array.isArray(v.documents)) {
      throw new TypeError("invalid ApplicationInput");
    }
    return v as ApplicationInput;
  },
});
const checkPollCodec = jsonCodec<CheckPollInput>({
  typeName: "CheckPollInput",
  decode: (value) => {
    const v = value as Partial<CheckPollInput>;
    if (typeof v.caseNumber !== "string" || typeof v.knownStatus !== "string") throw new TypeError("invalid CheckPollInput");
    return v as CheckPollInput;
  },
});
const pickupSlotCodec = jsonCodec<PickupSlotInput>({
  typeName: "PickupSlotInput",
  decode: (value) => {
    const v = value as Partial<PickupSlotInput>;
    if (typeof v.slot !== "string" || !v.slot) throw new TypeError("invalid PickupSlotInput");
    return v as PickupSlotInput;
  },
});

/** Overall application status: submitting, submitted, approved, slot selected, completed, refused, submission failed, check overdue, expired. */
const applicationStatus = new Attribute("application-status", stringCodec);
const caseNumber = new Attribute("case-number", stringCodec);
/** Latest consulate security check status: received, in review, approved, refused. */
const securityCheckStatus = new Attribute("security-check-status", stringCodec);
const travelerEmail = new Attribute("traveler-email", stringCodec);
const pickupSlot = new Attribute("pickup-slot", stringCodec);
const pickupSlotRequests = new Channel("pickup-slot-requests", stringCodec);
/** Best-effort live feed of check status changes; the Attribute is the record. */
export const securityCheckUpdates = new Stream("security-check-updates", stringCodec, 1 << 20);

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Submit the application to the consulate portal with a stable reference and record the case number."
class SubmitApplication implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "SubmitApplication";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 10 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordSubmissionFailed),
    };
  }

  public async execute(context: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    applicationStatus.set(context, "submitting");
    travelerEmail.set(context, input.traveler.email);
    const { caseNumber: submitted } = await this.services.portal.submitApplication(
      `application-${input.applicationNumber}`,
      input,
      context.cancellationSignal,
    );
    caseNumber.set(context, submitted);
    applicationStatus.set(context, "submitted");
    return goToMany(
      StepMovement.of(PollSecurityCheck, { caseNumber: submitted, knownStatus: "" }),
      StepMovement.of(SecurityCheckDeadline, submitted),
    );
  }
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record that the portal refused the submission after all tries and notify staff."
class RecordSubmissionFailed implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "RecordSubmissionFailed";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5, totalDurationMs: 10 * 60_000 } };
  }

  public async execute(context: Context, input: ApplicationInput): Promise<StepDecision> {
    applicationStatus.set(context, "submission failed");
    await this.services.notifier.notifyStaff(
      `Submission failed: ${input.applicationNumber}`,
      context.recoveryError?.detail ?? "portal refused the submission",
    );
    return gracefulComplete("submission failed");
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Look up the consulate check status until it changes and publish every change as it happens."
class PollSecurityCheck implements Step<CheckPollInput> {
  public readonly inputCodec = checkPollCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "PollSecurityCheck";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30 * 60_000,
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 5, totalDurationMs: 6 * 24 * 60 * 60_000 },
    };
  }

  public async execute(context: AsyncContext, input: CheckPollInput): Promise<StepDecision> {
    for (let poll = 0; poll < POLLS_PER_SLICE; poll++) {
      const status: PortalStatus = await this.services.portal.lookupStatus(
        input.caseNumber,
        AbortSignal.timeout(20_000),
      );
      if (status !== input.knownStatus) {
        securityCheckStatus.set(context, status);
        securityCheckUpdates.write(context, status);
        if (status === "approved") {
          applicationStatus.set(context, "approved");
          return withCancelingSteps(goTo(AwaitPickupSlot, input.caseNumber), SecurityCheckDeadline);
        }
        if (status === "refused") {
          applicationStatus.set(context, "refused");
          return withCancelingSteps(gracefulComplete("refused"), SecurityCheckDeadline);
        }
        return goTo(PollSecurityCheck, { caseNumber: input.caseNumber, knownStatus: status });
      }
      await context.recordHeartbeat(status);
      await sleep(this.services.pollIntervalMs, undefined, { signal: context.cancellationSignal });
    }
    return goTo(PollSecurityCheck, input);
  }
}

// dex:group group-id:check group-label:"Security check"
// dex:explanation text:"Record the check as overdue and notify staff when it has not finished within 3 days."
class SecurityCheckDeadline implements Step<string> {
  public readonly inputCodec = stringCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "SecurityCheckDeadline";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5, totalDurationMs: 10 * 60_000 } };
  }

  public waitFor(_context: Context, _caseNumber: string): Wait {
    return Wait.until(Timer.byDuration(SECURITY_CHECK_LIMIT_MS));
  }

  public async execute(context: Context, caseNumberValue: string): Promise<StepDecision> {
    applicationStatus.set(context, "check overdue");
    await this.services.notifier.notifyStaff(`Security check overdue: ${caseNumberValue}`, "No result after 3 days");
    return withCancelingSteps(gracefulComplete("check overdue"), PollSecurityCheck);
  }
}

// dex:group group-id:pickup group-label:"Passport pickup"
// dex:explanation text:"Wait for the traveler to pick a passport pickup slot and record it."
class AwaitPickupSlot implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "AwaitPickupSlot";
  }

  public waitFor(_context: Context, _caseNumber: string): Wait {
    return Wait.until(pickupSlotRequests.forOne());
  }

  public execute(context: Context, _caseNumber: string): StepDecision {
    const [slot] = pickupSlotRequests.results(context);
    pickupSlot.set(context, slot);
    applicationStatus.set(context, "completed");
    return gracefulComplete(slot);
  }
}

// dex:group group-id:expiry group-label:"Expiry"
// dex:explanation text:"Tell staff that the expiry cleanup failed after all tries so they can finish it by hand."
class RecordExpiryCleanupFailed implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly services: Services) {}

  public getStepType(): string {
    return "RecordExpiryCleanupFailed";
  }

  public async execute(context: Context): Promise<StepDecision> {
    applicationStatus.set(context, "expired");
    await this.services.notifier.notifyStaff(
      `Expiry cleanup failed: ${context.flowId}`,
      context.recoveryError?.detail ?? "unknown",
    );
    return forceComplete("expired");
  }
}

export class VisaApplicationFlow implements Flow<ApplicationInput> {
  private readonly submitApplication: SubmitApplication;
  private readonly recordSubmissionFailed: RecordSubmissionFailed;
  private readonly pollSecurityCheck: PollSecurityCheck;
  private readonly securityCheckDeadline: SecurityCheckDeadline;
  private readonly awaitPickupSlot = new AwaitPickupSlot();
  private readonly recordExpiryCleanupFailed: RecordExpiryCleanupFailed;

  public constructor(private readonly services: Services) {
    this.submitApplication = new SubmitApplication(services);
    this.recordSubmissionFailed = new RecordSubmissionFailed(services);
    this.pollSecurityCheck = new PollSecurityCheck(services);
    this.securityCheckDeadline = new SecurityCheckDeadline(services);
    this.recordExpiryCleanupFailed = new RecordExpiryCleanupFailed(services);
  }

  public getFlowType(): string {
    return "VisaApplicationFlow";
  }

  public getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.submitApplication).otherSteps(
      this.recordSubmissionFailed,
      this.pollSecurityCheck,
      this.securityCheckDeadline,
      this.awaitPickupSlot,
      this.recordExpiryCleanupFailed,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [applicationStatus, caseNumber, securityCheckStatus, travelerEmail, pickupSlot],
      channels: [pickupSlotRequests],
      streams: [securityCheckUpdates],
    };
  }

  /** Options to pass as `timeoutHandlerOptions` when starting the Flow. */
  public static timeoutHandlerOptions(): FlowTimeoutHandlerOptions {
    return {
      methodTimeoutMs: 2 * 60_000,
      retry: { maximumAttempts: 5, totalDurationMs: 15 * 60_000 },
      failure: FlowTimeoutHandlerFailure.proceedTo(RecordExpiryCleanupFailed),
    };
  }

  /** The 14-day legal limit: withdraw the consulate case, notify the traveler, close as expired. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const submittedCase = caseNumber.get(context);
    if (submittedCase) {
      await this.services.portal.withdrawCase(submittedCase, `withdraw-${context.flowId}`, context.cancellationSignal);
    }
    const email = travelerEmail.get(context);
    if (email) {
      await this.services.notifier.notifyTraveler(email, "Your visa application expired and was withdrawn");
    }
    applicationStatus.set(context, "expired");
    return forceComplete("expired");
  }

  // dex:input field-name:slot value-type:string source:user required:true description:"Pickup slot"
  @rpc({
    inputCodec: pickupSlotCodec,
    outputCodec: booleanCodec,
    lockAttributes: [applicationStatus.lock()],
    action: new Action({
      label: "Choose pickup slot",
      requiredPermission: "visa.pickup.choose",
      condition: whenAttributeMatches(applicationStatus, AttributeMatch.equalTo("approved")),
    }),
  })
  public choosePickupSlot(context: Context, input: PickupSlotInput): RPCResult<boolean> {
    if (applicationStatus.get(context) !== "approved") {
      return { output: false };
    }
    applicationStatus.set(context, "slot selected");
    pickupSlotRequests.publish(context, input.slot);
    return { output: true };
  }

  // dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
  // dex:field attribute-key:security-check-status value-type:string editable:false description:"Security check status"
  // dex:field attribute-key:case-number value-type:string editable:false description:"Consulate case number"
  // dex:field attribute-key:pickup-slot value-type:string editable:false description:"Pickup slot"
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexDisplay(context: Context): RPCResult<Record<string, unknown>> {
    return {
      output: {
        "application-status": applicationStatus.get(context) ?? null,
        "security-check-status": securityCheckStatus.get(context) ?? null,
        "case-number": caseNumber.get(context) ?? null,
        "pickup-slot": pickupSlot.get(context) ?? null,
      },
    };
  }

  // dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
  @rpc({ outputCodec: jsonCodec<Record<string, unknown>>() })
  public getDexSummary(context: Context): RPCResult<Record<string, unknown>> {
    return { output: { "application-status": applicationStatus.get(context) ?? null } };
  }
}

export const visaAttributes = { applicationStatus, caseNumber, securityCheckStatus, pickupSlot };
