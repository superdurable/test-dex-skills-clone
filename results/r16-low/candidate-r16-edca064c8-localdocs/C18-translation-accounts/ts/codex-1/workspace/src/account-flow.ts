import {
  Attribute, FlowAlreadyStartedError, FlowClosingError, IdReusePolicy, InitialAttribute, StepList,
  StepMovement, Timer, Wait, deadEnd, forceComplete, goTo, jsonCodec, rpc, voidCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  isDexError, isMissing, jobRunCodec, pollDelay, sameJob, vendorTimeoutMs,
  type Account, type JobRun,
} from "./model.js";

interface Intake {
  mode: "open" | "draining" | "closed";
  closeRequestedAt?: number;
  waiting: JobRun[];
  running: JobRun[];
}

interface Offer {
  job: JobRun;
}
export type Admission = "granted" | "waiting" | "full" | "closed" | "unavailable";

export const intakeState = new Attribute("intake", jsonCodec<Intake>());
const intakeLock = [intakeState.lock()];
const openIntake: Intake = { mode: "open", waiting: [], running: [] };
const maxRunning = 25;
const maxWaiting = 500;

interface JobLookup {
  status(job: JobRun): Promise<"open" | "settled" | "uncertain">;
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Open a new account intake and watch its waiting list."
class OpenIntake implements Step<void> {
  public readonly inputCodec = voidCodec;
  getStepType(): string { return "OpenIntake"; }
  execute(_context: Context, _input: void): StepDecision { return goTo(SweepWaiting, undefined); }
}

// dex:group group-id:waiting group-label:"Waiting list"
// dex:explanation text:"Reconcile the head of the waiting list if its job has ended."
class SweepWaiting implements Step<void> {
  public readonly inputCodec = voidCodec;
  constructor(private readonly jobs: JobLookup, private readonly pollMs: number) {}
  getStepType(): string { return "SweepWaiting"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(this.pollMs * 3)); }
  async execute(context: Context): Promise<StepDecision> {
    const intake = intakeState.get(context)!;
    if (intake.mode !== "open") return deadEnd();
    const head = intake.waiting[0];
    if (head && await this.jobs.status(head) !== "open") return goTo(ForgetWaiting, head);
    return goTo(SweepWaiting, undefined);
  }
}

// dex:group group-id:waiting group-label:"Waiting list"
// dex:explanation text:"Remove a waiting entry whose job has already closed."
class ForgetWaiting implements Step<JobRun> {
  public readonly inputCodec = jobRunCodec;
  getStepType(): string { return "ForgetWaiting"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: intakeLock }; }
  execute(context: Context, job: JobRun): StepDecision {
    const intake = intakeState.get(context)!;
    if (intake.mode !== "open") return deadEnd();
    intakeState.set(context, { ...intake, waiting: intake.waiting.filter(item => !sameJob(item, job)) });
    return goTo(SweepWaiting, undefined);
  }
}

// dex:group group-id:slots group-label:"Translation slots"
// dex:explanation text:"Keep a slot assigned until the exact translation job run settles."
class WatchTranslation implements Step<JobRun> {
  public readonly inputCodec = jobRunCodec;
  constructor(private readonly jobs: JobLookup, private readonly pollMs: number) {}
  getStepType(): string { return "WatchTranslation"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(pollDelay(this.pollMs))); }
  async execute(_context: Context, job: JobRun): Promise<StepDecision> {
    const status = await this.jobs.status(job);
    if (status === "open") return goTo(WatchTranslation, job);
    if (status === "uncertain") return goTo(HoldUncertainSlot, job);
    return goTo(ReleaseSlot, job);
  }
}

// dex:group group-id:slots group-label:"Translation slots"
// dex:explanation text:"Hold an uncertain slot through the vendor's maximum call duration."
class HoldUncertainSlot implements Step<JobRun> {
  public readonly inputCodec = jobRunCodec;
  getStepType(): string { return "HoldUncertainSlot"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(vendorTimeoutMs)); }
  execute(_context: Context, job: JobRun): StepDecision { return goTo(ReleaseSlot, job); }
}

// dex:group group-id:slots group-label:"Translation slots"
// dex:explanation text:"Return a settled slot and finish closing a fully drained intake."
class ReleaseSlot implements Step<JobRun> {
  public readonly inputCodec = jobRunCodec;
  getStepType(): string { return "ReleaseSlot"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: intakeLock }; }
  execute(context: Context, job: JobRun): StepDecision {
    const intake = intakeState.get(context)!;
    const running = intake.running.filter(item => !sameJob(item, job));
    if (intake.mode === "draining" && running.length === 0) {
      intakeState.set(context, { ...intake, running, mode: "closed" });
      return forceComplete();
    }
    intakeState.set(context, { ...intake, running });
    return deadEnd();
  }
}

// dex:group group-id:close group-label:"Close intake"
// dex:explanation text:"Shut down an intake that had no slots to drain."
class CloseEmptyIntake implements Step<void> {
  public readonly inputCodec = voidCodec;
  getStepType(): string { return "CloseEmptyIntake"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: intakeLock }; }
  execute(context: Context): StepDecision {
    const intake = intakeState.get(context)!;
    intakeState.set(context, { ...intake, mode: "closed" });
    return forceComplete();
  }
}

export class AccountIntakeFlow implements Flow<void> {
  private readonly openIntake = new OpenIntake();
  private readonly sweepWaiting: SweepWaiting;
  private readonly forgetWaiting = new ForgetWaiting();
  private readonly watchTranslation: WatchTranslation;
  private readonly holdUncertainSlot = new HoldUncertainSlot();
  private readonly releaseSlot = new ReleaseSlot();
  private readonly closeEmptyIntake = new CloseEmptyIntake();

  constructor(jobs: JobLookup, pollMs: number) {
    this.sweepWaiting = new SweepWaiting(jobs, pollMs);
    this.watchTranslation = new WatchTranslation(jobs, pollMs);
  }

  getFlowType(): string { return "AccountIntakeFlow"; }
  getSteps(): StepList<void> {
    return StepList.startStep(this.openIntake).otherSteps(
      this.sweepWaiting, this.forgetWaiting, this.watchTranslation,
      this.holdUncertainSlot, this.releaseSlot, this.closeEmptyIntake,
    );
  }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [intakeState] }; }

  @rpc({ lockAttributes: intakeLock })
  offer(context: Context, { job }: Offer): RPCResult<{ admission: Admission }> {
    const intake = intakeState.get(context)!;
    if (intake.running.some(item => sameJob(item, job))) {
      return { output: { admission: "granted" } };
    }
    if (intake.mode !== "open") return { output: { admission: "closed" } };

    const index = intake.waiting.findIndex(item => sameJob(item, job));
    const next = index === 0 || intake.waiting.length === 0;
    if (next && intake.running.length < maxRunning) {
      const waiting = index === 0 ? intake.waiting.slice(1) : intake.waiting;
      intakeState.set(context, { ...intake, waiting, running: [...intake.running, job] });
      return {
        output: { admission: "granted" },
        nextSteps: [StepMovement.of(WatchTranslation, job)],
      };
    }
    if (index === -1) {
      if (intake.waiting.length === maxWaiting) return { output: { admission: "full" } };
      intakeState.set(context, { ...intake, waiting: [...intake.waiting, job] });
    }
    return { output: { admission: "waiting" } };
  }

  @rpc({ lockAttributes: intakeLock })
  withdraw(context: Context, job: JobRun): void {
    const intake = intakeState.get(context)!;
    const waiting = intake.waiting.filter(item => !sameJob(item, job));
    if (waiting.length !== intake.waiting.length) intakeState.set(context, { ...intake, waiting });
  }

  @rpc({ lockAttributes: intakeLock })
  closeIntake(context: Context): RPCResult<{ mode: Intake["mode"] }> {
    const intake = intakeState.get(context)!;
    if (intake.mode !== "open") return { output: { mode: intake.mode } };

    intakeState.set(context, {
      ...intake, mode: "draining", closeRequestedAt: Date.now(), waiting: [],
    });
    if (intake.running.length === 0) {
      return { output: { mode: "draining" }, nextSteps: [StepMovement.of(CloseEmptyIntake, undefined)] };
    }
    return { output: { mode: "draining" } };
  }
}

export function intakeId(account: Account): string {
  return `translation-intake-${account}`;
}

export class AccountAccess {
  constructor(private readonly client: () => Client, private readonly flow: AccountIntakeFlow) {}

  async offer(account: Account, job: JobRun, jobStartedAt: Date, signal: AbortSignal): Promise<Admission> {
    const client = this.client();
    const id = intakeId(account);
    try {
      const current = await client.describeFlow(id).catch(error => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      signal.throwIfAborted();
      if (current?.status === "running") {
        return (await client.invokeRPC(this.flow.offer, id, { job }, current.runId)).admission;
      }
      if (current) {
        const [intake] = await client.getAttributes(id, intakeState);
        if (intake?.closeRequestedAt !== undefined && jobStartedAt.getTime() < intake.closeRequestedAt) {
          return "closed";
        }
      }
      signal.throwIfAborted();
      const runId = await client.startFlow(this.flow, id, undefined, {
        requestId: `open-after-${current?.runId ?? "initial"}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        attributes: [InitialAttribute.of(intakeState, openIntake)],
      });
      signal.throwIfAborted();
      return (await client.invokeRPC(this.flow.offer, id, { job }, runId)).admission;
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError || isDexError(error)) return "unavailable";
      throw error;
    }
  }

  async withdraw(account: Account, job: JobRun): Promise<void> {
    try {
      await this.client().invokeRPC(this.flow.withdraw, intakeId(account), job);
    } catch (error) {
      if (!isMissing(error) && !(error instanceof FlowClosingError)) throw error;
    }
  }
}
