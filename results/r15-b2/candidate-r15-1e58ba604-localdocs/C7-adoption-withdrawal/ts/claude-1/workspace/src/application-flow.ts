import {
  Attribute,
  Channel,
  FlowAlreadyStartedError,
  FlowNotActiveOrNotFoundError,
  InitialAttribute,
  StepList,
  Timer,
  Wait,
  declareRPCMethod,
  goTo,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
} from "@superdurable/dex";
import { timerMs, type AppConfig } from "./config.js";
import {
  HomeVisitFlow,
  visitApplicationNumber,
  visitStartOptions,
  type VisitInput,
} from "./home-visit-flow.js";

export interface ApplicationInput {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
}

export interface WithdrawInput {
  readonly reason?: string;
}

export interface DecisionInput {
  readonly decision: "approve" | "decline";
  readonly counselor?: string;
  readonly reason?: string;
}

/** What the visit job reported to this application. */
export type VisitResult = "pass" | "fail" | "cancelled" | "timed_out" | "error";

interface WaitInput {
  readonly delayMs: number;
}
interface VisitResultInput {
  readonly result: VisitResult;
}

const applicationInputCodec = jsonCodec<ApplicationInput>();
const withdrawInputCodec = jsonCodec<WithdrawInput>();
const decisionInputCodec = jsonCodec<DecisionInput>();
const waitInputCodec = jsonCodec<WaitInput>();
const visitResultCodec = jsonCodec<VisitResultInput>();

/**
 * Application stage, and the lock that orders withdrawal, counselor decision and the
 * visit-result step: awaiting_visit | awaiting_decision | approved | declined | withdrawn.
 */
export const stage = new Attribute("stage", stringCodec);
export const applicationNumberAttr = new Attribute("application-number", stringCodec);
export const applicantAttr = new Attribute("applicant", stringCodec);
export const animalAttr = new Attribute("animal", stringCodec);
export const visitNumberAttr = new Attribute("visit-number", stringCodec);
export const visitRunIdAttr = new Attribute("visit-run-id", stringCodec);
export const visitResultAttr = new Attribute("visit-result", stringCodec);
export const decisionReasonAttr = new Attribute("decision-reason", stringCodec);
export const decidedByAttr = new Attribute("decided-by", stringCodec);
/** Set after a withdrawal when the running visit was stopped. */
export const stoppedVisitNumberAttr = new Attribute("stopped-visit-number", stringCodec);

const withdrawals = new Channel("withdrawals", stringCodec);
const decisions = new Channel("decisions", stringCodec);

export function visitNumberFor(applicationNumber: string): string {
  return `visit-${applicationNumber}`;
}

function nextDelay(config: AppConfig, delayMs: number): number {
  return Math.min(delayMs * 2, config.appPollMaxMs);
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Starts the home visit job under the application's visit number."
class StartVisit implements Step<ApplicationInput> {
  public readonly inputCodec = applicationInputCodec;

  public constructor(
    private readonly visitFlow: HomeVisitFlow,
    private readonly clientProvider: () => Client,
    private readonly config: AppConfig,
  ) {}

  public getStepType(): string {
    return "StartVisit";
  }

  public async execute(context: AsyncContext, input: ApplicationInput): Promise<StepDecision> {
    if (stage.get(context) === "withdrawn") {
      return goTo(HandleWithdrawal, { reason: "withdrawn before the visit started" });
    }
    const client = this.clientProvider();
    const visitNumber = visitNumberFor(input.applicationNumber);
    const visitInput: VisitInput = {
      visitNumber,
      applicationNumber: input.applicationNumber,
      applicant: input.applicant,
      animal: input.animal,
    };
    let runId: string;
    try {
      runId = await client.startFlow(
        this.visitFlow,
        visitNumber,
        visitInput,
        visitStartOptions(this.config, `application-${input.applicationNumber}-visit`),
      );
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Someone else started this visit number. It is ours only if it names our application.
      const [owner] = await client.getAttributes(visitNumber, visitApplicationNumber);
      if (owner !== input.applicationNumber) {
        throw new Error(`visit number ${visitNumber} belongs to another application`);
      }
      runId = (await client.describeFlow(visitNumber)).runId;
    }
    visitNumberAttr.set(context, visitNumber);
    visitRunIdAttr.set(context, runId);
    return goTo(AwaitVisit, { delayMs: this.config.appPollFirstMs });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Waits for the visit job to end, polling its run status; a withdrawal interrupts the wait."
class AwaitVisit implements Step<WaitInput> {
  public readonly inputCodec = waitInputCodec;

  public constructor(
    private readonly clientProvider: () => Client,
    private readonly config: AppConfig,
  ) {}

  public getStepType(): string {
    return "AwaitVisit";
  }

  public waitFor(_context: Context, input: WaitInput): Wait {
    return Wait.anyOf(withdrawals.forOne(), Timer.byDuration(timerMs(input.delayMs), "visit-check"));
  }

  public async execute(context: AsyncContext, input: WaitInput): Promise<StepDecision> {
    if (withdrawals.results(context).length > 0) {
      return goTo(HandleWithdrawal, { reason: "withdrawn during the visit" });
    }
    const client = this.clientProvider();
    const visitNumber = visitNumberAttr.get(context) as string;
    const runId = visitRunIdAttr.get(context) as string;
    const info = await client.describeFlow(visitNumber);
    if (info.runId === runId && info.status === "running") {
      return goTo(AwaitVisit, { delayMs: nextDelay(this.config, input.delayMs) });
    }
    let result: VisitResult = "error";
    if (info.runId === runId && info.status === "completed") {
      const flowResult = await client.waitForFlow(visitNumber, 10_000);
      if (flowResult.status === "completed") {
        const outcome = flowResult.singleOutput(stringCodec);
        if (outcome === "pass" || outcome === "fail" || outcome === "cancelled" || outcome === "timed_out") {
          result = outcome;
        }
      }
    }
    return goTo(DecideAfterVisit, { result });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Applies the visit result under the stage lock; a withdrawal that got there first wins."
class DecideAfterVisit implements Step<VisitResultInput> {
  public readonly inputCodec = visitResultCodec;

  public getStepType(): string {
    return "DecideAfterVisit";
  }

  public getStepOptions() {
    return { executeLockAttributes: [stage.lock()] };
  }

  public execute(context: Context, input: VisitResultInput): StepDecision {
    if (stage.get(context) === "withdrawn") {
      return goTo(HandleWithdrawal, { reason: "withdrawn at the visit result" });
    }
    visitResultAttr.set(context, input.result);
    if (input.result === "pass") {
      stage.set(context, "awaiting_decision");
      return goTo(AwaitDecision, { delayMs: 0 });
    }
    stage.set(context, "declined");
    decisionReasonAttr.set(context, `home visit ${input.result}`);
    return gracefulComplete("declined");
  }
}

// dex:group group-id:decision group-label:"Counselor decision"
// dex:explanation text:"Waits for the adoption counselor's decision; a withdrawal ranks first."
class AwaitDecision implements Step<WaitInput> {
  public readonly inputCodec = waitInputCodec;

  public getStepType(): string {
    return "AwaitDecision";
  }

  public waitFor(_context: Context, _input: WaitInput): Wait {
    // Withdrawal is declared first, so it wins when both are ready in the same check.
    return Wait.anyOf(withdrawals.forOne(), decisions.forOne());
  }

  public execute(context: Context, _input: WaitInput): StepDecision {
    if (withdrawals.results(context).length > 0) {
      return goTo(HandleWithdrawal, { reason: "withdrawn before the counselor decided" });
    }
    const [decision] = decisions.results(context);
    return gracefulComplete(decision ?? stage.get(context) ?? "unknown");
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Stops the home visit if it is still going, records which visit number was stopped, and closes as withdrawn."
class HandleWithdrawal implements Step<WithdrawInput> {
  public readonly inputCodec = withdrawInputCodec;

  public constructor(
    private readonly visitFlow: HomeVisitFlow,
    private readonly clientProvider: () => Client,
  ) {}

  public getStepType(): string {
    return "HandleWithdrawal";
  }

  public getStepOptions() {
    return { executeMethodTimeoutMs: 120_000, heartbeatTimeoutMs: 120_000 };
  }

  public async execute(context: AsyncContext, input: WithdrawInput): Promise<StepDecision> {
    const visitNumber = visitNumberAttr.get(context);
    const runId = visitRunIdAttr.get(context);
    if (visitNumber && runId && visitResultAttr.get(context) === undefined) {
      const client = this.clientProvider();
      let stopping = false;
      try {
        const answer = await client.invokeRPC(
          this.visitFlow.stopVisit,
          visitNumber,
          { reason: input.reason ?? "application withdrawn" },
          runId,
        );
        stopping = answer === "stopping";
      } catch (error) {
        // The tracked run is already closed: nothing is going on any more.
        if (!(error instanceof FlowNotActiveOrNotFoundError)) throw error;
      }
      if (stopping) {
        // Learn the outcome from the run, not from a report: wait until the job closed.
        const result = await client.waitForFlow(visitNumber, 60_000);
        if (result.status === "completed" && result.singleOutput(stringCodec) === "cancelled") {
          stoppedVisitNumberAttr.set(context, visitNumber);
          visitResultAttr.set(context, "cancelled");
        } else if (result.status === "completed") {
          visitResultAttr.set(context, result.singleOutput(stringCodec));
        }
      }
    }
    stage.set(context, "withdrawn");
    return gracefulComplete("withdrawn");
  }
}

/** One adoption application. The Flow ID is the application number. */
export class ApplicationFlow implements Flow<ApplicationInput> {
  private readonly startVisit: StartVisit;
  private readonly awaitVisit: AwaitVisit;
  private readonly decideAfterVisit = new DecideAfterVisit();
  private readonly awaitDecision = new AwaitDecision();
  private readonly handleWithdrawal: HandleWithdrawal;

  public constructor(visitFlow: HomeVisitFlow, clientProvider: () => Client, config: AppConfig) {
    this.startVisit = new StartVisit(visitFlow, clientProvider, config);
    this.awaitVisit = new AwaitVisit(clientProvider, config);
    this.handleWithdrawal = new HandleWithdrawal(visitFlow, clientProvider);
  }

  public getFlowType(): string {
    return "ApplicationFlow";
  }

  public getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.startVisit).otherSteps(
      this.awaitVisit,
      this.decideAfterVisit,
      this.awaitDecision,
      this.handleWithdrawal,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [
        stage,
        applicationNumberAttr,
        applicantAttr,
        animalAttr,
        visitNumberAttr,
        visitRunIdAttr,
        visitResultAttr,
        decisionReasonAttr,
        decidedByAttr,
        stoppedVisitNumberAttr,
      ],
      channels: [withdrawals, decisions],
    };
  }

  /** The applicant withdraws. Answers "withdrawn", or the final stage when it is too late. */
  public withdraw(context: Context, input: WithdrawInput): RPCResult<string> {
    const current = stage.get(context) ?? "awaiting_visit";
    if (current === "awaiting_visit" || current === "awaiting_decision") {
      stage.set(context, "withdrawn");
      decisionReasonAttr.set(context, input.reason ?? "withdrawn by applicant");
      withdrawals.publish(context, input.reason ?? "withdrawn");
      return { output: "withdrawn" };
    }
    return { output: current };
  }

  /** The adoption counselor decides. Answers the new stage, or "not_awaiting_decision:<stage>". */
  public decide(context: Context, input: DecisionInput): RPCResult<string> {
    const current = stage.get(context) ?? "awaiting_visit";
    if (current !== "awaiting_decision") return { output: `not_awaiting_decision:${current}` };
    const next = input.decision === "approve" ? "approved" : "declined";
    stage.set(context, next);
    if (input.reason) decisionReasonAttr.set(context, input.reason);
    if (input.counselor) decidedByAttr.set(context, input.counselor);
    decisions.publish(context, next);
    return { output: next };
  }
}

declareRPCMethod(ApplicationFlow, "withdraw", {
  inputCodec: withdrawInputCodec,
  outputCodec: stringCodec,
  lockAttributes: [stage.lock()],
});
declareRPCMethod(ApplicationFlow, "decide", {
  inputCodec: decisionInputCodec,
  outputCodec: stringCodec,
  lockAttributes: [stage.lock()],
});

export function initialAttributes(input: ApplicationInput) {
  return [
    InitialAttribute.of(stage, "awaiting_visit"),
    InitialAttribute.of(applicationNumberAttr, input.applicationNumber),
    InitialAttribute.of(applicantAttr, input.applicant),
    InitialAttribute.of(animalAttr, input.animal),
  ];
}
