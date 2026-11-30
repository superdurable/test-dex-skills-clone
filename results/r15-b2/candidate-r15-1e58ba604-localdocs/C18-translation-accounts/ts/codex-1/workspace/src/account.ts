import {
  Attribute, type Client, type Context, DexServiceError, type Flow,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, type RPCResult, type Step,
  type StepDecision, type StepOptions, StepList, StepMovement, Timer, Wait,
  deadEnd, declareRPCMethod, forceComplete, goTo, goToMany, jsonCodec, stringCodec,
} from "@superdurable/dex";
import { type Account, type Job, controlPlaneRetry, intakeJob, maxRunning, maxWaiting } from "./model.js";
import { type TranslationFlow, translationJob, translationRecord } from "./translation.js";

export interface AccountState {
  readonly phase: "open" | "draining" | "closed";
  readonly waiting: readonly string[];
  readonly running: readonly string[];
  readonly dispatchScheduled: boolean;
}

export const accountState = new Attribute("account-state", jsonCodec<AccountState>());
export const emptyAccount: AccountState = {
  phase: "closed", waiting: [], running: [], dispatchScheduled: false,
};
const accountLocks = [accountState.lock()];

export function accountFlowId(account: Account): string {
  return `vendor-${account}`;
}

export function accountCounts(account: Account, state: AccountState) {
  return { account, phase: state.phase, waiting: state.waiting.length, running: state.running.length };
}

export async function findRun(client: Client, flowId: string) {
  try {
    return await client.describeFlow(flowId);
  } catch (error) {
    if (error instanceof FlowNotFoundError) return undefined;
    throw error;
  }
}

export async function openAccount(client: Client, flow: AccountFlow, account: Account): Promise<string> {
  const flowId = accountFlowId(account);
  const latest = await findRun(client, flowId);
  if (latest?.status === "running") return latest.runId;
  return await client.startFlow(flow, flowId, account, {
    requestId: `open:${latest?.runId ?? "first"}`,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
    attributes: [InitialAttribute.of(accountState, { ...emptyAccount, phase: "open" })],
  });
}

export type Admission = "accepted" | "full" | "draining";

type ChildDisposition =
  | { kind: "eligible" | "superseded" }
  | { kind: "started"; runId: string };

export async function findChild(client: Client, translation: TranslationFlow, job: Job): Promise<ChildDisposition> {
  const latest = await findRun(client, job.translationNumber);
  if (!latest) return { kind: "eligible" };
  if (latest.runId === job.previousRunId) {
    return latest.status === "running" ? { kind: "superseded" } : { kind: "eligible" };
  }
  const current = await client.invokeRPC(translation.readTranslation, job.translationNumber, latest.runId);
  return current.job.intakeId === job.intakeId
    ? { kind: "started", runId: latest.runId }
    : { kind: "superseded" };
}

function scheduleDispatch(state: AccountState): boolean {
  if (state.dispatchScheduled) return false;
  if (state.phase === "draining") return state.running.length === 0;
  return state.phase === "open" && state.waiting.length > 0 && state.running.length < maxRunning;
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Open the account and wait for its first admission or close request."
class OpenIntake implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return "OpenIntake"; }
  execute(_context: Context, _account: string): StepDecision { return deadEnd(); }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Reserve a slot for the next queued document while the account is open."
class DispatchTranslation implements Step<void> {
  getStepType() { return "DispatchTranslation"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: accountLocks, executeRetry: controlPlaneRetry };
  }

  execute(context: Context): StepDecision {
    const state = accountState.get(context)!;
    if (state.phase === "draining" && state.running.length === 0) {
      accountState.set(context, emptyAccount);
      return forceComplete();
    }
    const [intakeId, ...waiting] = state.waiting;
    if (state.phase !== "open" || state.running.length >= maxRunning || intakeId === undefined) {
      accountState.set(context, { ...state, dispatchScheduled: false });
      return deadEnd();
    }
    accountState.set(context, { ...state, waiting, running: [...state.running, intakeId] });
    return goToMany(
      StepMovement.of(StartTranslation, { intakeId, delayed: false }),
      StepMovement.of(DispatchTranslation, undefined),
    );
  }
}

interface StartInput { readonly intakeId: string; readonly delayed: boolean; }
interface ClaimedRun { readonly intakeId: string; readonly translationNumber: string; readonly runId: string; }

// dex:group group-id:jobs group-label:"Translation jobs"
// dex:explanation text:"Start the independently tracked translation and remember its run ID."
class StartTranslation implements Step<StartInput> {
  constructor(private readonly client: () => Client, private readonly translation: TranslationFlow) {}
  getStepType() { return "StartTranslation"; }
  getStepOptions(): StepOptions {
    return { waitForFailure: "proceed", executeRetry: controlPlaneRetry };
  }
  waitFor(_context: Context, input: StartInput): Wait {
    return input.delayed ? Wait.until(Timer.byDuration(3_000)) : Wait.skipImmediately();
  }

  async execute(_context: Context, input: StartInput): Promise<StepDecision> {
    const { intakeId } = input;
    const getClient = this.client;
    const client = getClient();
    try {
      const [job] = await client.getAttributes(intakeId, intakeJob);
      if (!job) throw new Error(`Missing intake request ${intakeId}`);
      const child = await findChild(client, this.translation, job);
      if (child.kind === "superseded") return goTo(ReleaseSlot, intakeId);
      const runId = child.kind === "started" ? child.runId :
        await client.startFlow(this.translation, job.translationNumber, job, {
          requestId: job.intakeId,
          ignoreAlreadyStarted: true,
          idReusePolicy: job.previousRunId ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
          attributes: [
            InitialAttribute.of(translationJob, job),
            InitialAttribute.of(translationRecord, { status: "scheduled" }),
          ],
        });
      return goTo(ObserveTranslation, { intakeId, translationNumber: job.translationNumber, runId });
    } catch (error) {
      // A missing intake may have been purged after it had already handed off.
      if (error instanceof FlowNotFoundError && error.flowId === intakeId) return goTo(ReleaseSlot, intakeId);
      if (error instanceof DexServiceError) return goTo(StartTranslation, { intakeId, delayed: true });
      throw error;
    }
  }
}

// dex:group group-id:jobs group-label:"Translation jobs"
// dex:explanation text:"Keep the slot occupied until Dex observes the claimed translation run end."
class ObserveTranslation implements Step<ClaimedRun> {
  constructor(private readonly client: () => Client) {}
  getStepType() { return "ObserveTranslation"; }
  getStepOptions(): StepOptions {
    return { waitForFailure: "proceed", executeRetry: controlPlaneRetry };
  }
  waitFor(): Wait { return Wait.until(Timer.byDuration(3_000)); }

  async execute(_context: Context, child: ClaimedRun): Promise<StepDecision> {
    const getClient = this.client;
    try {
      const latest = await findRun(getClient(), child.translationNumber);
      // Reuse can only start after the prior run ends. A new run cannot keep this slot.
      if (!latest || latest.runId !== child.runId || latest.status !== "running") {
        return goTo(ReleaseSlot, child.intakeId);
      }
    } catch (error) {
      if (!(error instanceof DexServiceError)) throw error;
    }
    return goTo(ObserveTranslation, child);
  }
}

// dex:group group-id:jobs group-label:"Translation jobs"
// dex:explanation text:"Release a finished translation's slot and wake the dispatcher if needed."
class ReleaseSlot implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return "ReleaseSlot"; }
  getStepOptions(): StepOptions {
    return { executeLockAttributes: accountLocks, executeRetry: controlPlaneRetry };
  }

  execute(context: Context, intakeId: string): StepDecision {
    const state = accountState.get(context)!;
    const updated = { ...state, running: state.running.filter(id => id !== intakeId) };
    if (scheduleDispatch(updated)) {
      accountState.set(context, { ...updated, dispatchScheduled: true });
      return goTo(DispatchTranslation, undefined);
    }
    accountState.set(context, updated);
    return deadEnd();
  }
}

export class AccountFlow implements Flow<string> {
  private readonly open = new OpenIntake();
  private readonly dispatch = new DispatchTranslation();
  private readonly start: StartTranslation;
  private readonly observe: ObserveTranslation;
  private readonly release = new ReleaseSlot();

  constructor(client: () => Client, translation: TranslationFlow) {
    this.start = new StartTranslation(client, translation);
    this.observe = new ObserveTranslation(client);
  }

  getFlowType() { return "VendorAccount"; }
  getSteps() { return StepList.startStep(this.open).otherSteps(this.dispatch, this.start, this.observe, this.release); }
  getPersistenceSchema() { return { attributes: [accountState] }; }

  admitDocument(context: Context, intakeId: string): RPCResult<Admission> {
    const state = accountState.get(context)!;
    if (state.waiting.includes(intakeId) || state.running.includes(intakeId)) return { output: "accepted" };
    if (state.phase !== "open") return { output: "draining" };
    if (state.waiting.length >= maxWaiting) return { output: "full" };
    const updated = { ...state, waiting: [...state.waiting, intakeId] };
    const startDispatch = scheduleDispatch(updated);
    accountState.set(context, { ...updated, dispatchScheduled: updated.dispatchScheduled || startDispatch });
    if (startDispatch) return { output: "accepted", nextSteps: [StepMovement.of(DispatchTranslation, undefined)] };
    return { output: "accepted" };
  }

  closeIntake(context: Context): RPCResult<{ phase: AccountState["phase"]; waiting: number; running: number }> {
    const state = accountState.get(context)!;
    if (state.phase !== "open") {
      return { output: { phase: state.phase, waiting: state.waiting.length, running: state.running.length } };
    }
    // Intake Flows keep these requests and will re-offer them once this run has ended.
    const updated: AccountState = { ...state, phase: "draining", waiting: [] };
    const startDispatch = scheduleDispatch(updated);
    accountState.set(context, { ...updated, dispatchScheduled: updated.dispatchScheduled || startDispatch });
    const output = { phase: "draining" as const, waiting: 0, running: updated.running.length };
    if (startDispatch) return { output, nextSteps: [StepMovement.of(DispatchTranslation, undefined)] };
    return { output };
  }
}

declareRPCMethod(AccountFlow, "admitDocument", {
  inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: accountLocks,
});
declareRPCMethod(AccountFlow, "closeIntake", { lockAttributes: accountLocks });
