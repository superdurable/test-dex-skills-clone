import { Attribute, Channel, ExecuteFailure, Join, StepList, StepMovement, Wait, doubleCodec, goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, stringCodec } from '@superdurable/dex';
import type { Context, Flow, JoinRound, PersistenceSchema, Step, StepDecision, StepOptions } from '@superdurable/dex';

export interface Adjustment { department: string; amount: number; failOpen?: boolean; obsolete?: boolean; failSave?: boolean }
export interface RoundInput { initialBalance: number; adjustments: Adjustment[] }
export interface Outcome { department: string; status: 'saved' | 'failed' | 'withdrawn'; startedAt: string | null; finishedAt: string | null; stage?: string }
interface Work { adjustment: Adjustment; round: JoinRound; startedAt?: string; base?: number; revised?: number }
export interface Report { finalBalance: number; outcomes: Outcome[] }

export const balance = new Attribute('balance', doubleCodec);
export const report = new Attribute('report', jsonCodec<Report>());
const permit = new Channel('spreadsheet-permit', stringCodec);
const finished = new Join('adjustments-finished', jsonCodec<Outcome>());

// These functions stand in for remote calls. The input flags make failures deterministic.
export const fakeServices = {
  async check(_a: Adjustment): Promise<void> {},
  async open(a: Adjustment, current: number): Promise<number> { if (a.failOpen) throw new Error('open failed'); return current; },
  async compute(a: Adjustment, current: number): Promise<{ obsolete: boolean; revised: number }> { return { obsolete: !!a.obsolete, revised: current + a.amount }; },
  async save(a: Adjustment, _revised: number): Promise<void> { if (a.failSave) throw new Error('save failed'); },
};

// dex:group group-id:setup group-label:"Start round"
// dex:explanation text:"Start all approval checks and prepare the exclusive spreadsheet permit."
class Start implements Step<RoundInput> {
  getStepType() { return 'Start'; }
  execute(c: Context, input: RoundInput): StepDecision {
    balance.set(c, input.initialBalance);
    permit.publish(c, 'available');
    return goToMany(...finished.fork(c, input.adjustments.map(adjustment => round => StepMovement.of(Check, { adjustment, round })), round => StepMovement.of(Collect, round)));
  }
}
// dex:group group-id:approval group-label:"Approve adjustments"
// dex:explanation text:"Check each department independently."
class Check implements Step<Work> {
  getStepType() { return 'Check'; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 8 * 60 * 60_000, heartbeatTimeoutMs: 8 * 60 * 60_000, executeRetry: { maximumAttempts: 2 }, executeFailure: ExecuteFailure.proceedTo(CheckFailed) }; }
  async execute(_c: Context, w: Work): Promise<StepDecision> { await fakeServices.check(w.adjustment); return goTo(Acquire, w); }
}
// dex:group group-id:approval group-label:"Approve adjustments"
// dex:explanation text:"Record an exhausted approval check without taking the permit."
class CheckFailed implements Step<Work> {
  getStepType() { return 'CheckFailed'; }
  execute(c: Context, w: Work): StepDecision { return finished.endBranch(c, w.round, { department: w.adjustment.department, status: 'failed', startedAt: null, finishedAt: null, stage: 'check' }); }
}
// dex:group group-id:revision group-label:"Apply adjustment"
// dex:explanation text:"Wait for the exclusive permit before starting a draft."
class Acquire implements Step<Work> {
  getStepType() { return 'Acquire'; }
  waitFor() { return Wait.until(permit.forOne()); }
  execute(_c: Context, w: Work): StepDecision { return goTo(Open, { ...w, startedAt: new Date().toISOString() }); }
}
const retry = (target: typeof RevisionFailed, timeout: number): StepOptions => ({ executeMethodTimeoutMs: timeout, heartbeatTimeoutMs: timeout, executeRetry: { maximumAttempts: 2 }, executeFailure: ExecuteFailure.proceedTo(target) });
// dex:group group-id:revision group-label:"Apply adjustment"
// dex:explanation text:"Open a draft based on the last saved balance."
class Open implements Step<Work> {
  getStepType() { return 'Open'; }
  getStepOptions() { return retry(RevisionFailed, 60_000); }
  async execute(c: Context, w: Work): Promise<StepDecision> { const base = await fakeServices.open(w.adjustment, balance.get(c)!); return goTo(Compute, { ...w, base }); }
}
// dex:group group-id:revision group-label:"Apply adjustment"
// dex:explanation text:"Compute the revision or withdraw an obsolete adjustment."
class Compute implements Step<Work> {
  getStepType() { return 'Compute'; }
  getStepOptions() { return retry(RevisionFailed, 30 * 60_000); }
  async execute(c: Context, w: Work): Promise<StepDecision> {
    const result = await fakeServices.compute(w.adjustment, w.base!);
    if (result.obsolete) { permit.publish(c, 'available'); return finished.endBranch(c, w.round, { department: w.adjustment.department, status: 'withdrawn', startedAt: w.startedAt!, finishedAt: new Date().toISOString() }); }
    return goTo(Save, { ...w, revised: result.revised });
  }
}
// dex:group group-id:revision group-label:"Apply adjustment"
// dex:explanation text:"Save the computed revision and release the permit."
class Save implements Step<Work> {
  getStepType() { return 'Save'; }
  getStepOptions() { return retry(RevisionFailed, 60_000); }
  async execute(c: Context, w: Work): Promise<StepDecision> {
    await fakeServices.save(w.adjustment, w.revised!);
    balance.set(c, w.revised!);
    permit.publish(c, 'available');
    return finished.endBranch(c, w.round, { department: w.adjustment.department, status: 'saved', startedAt: w.startedAt!, finishedAt: new Date().toISOString() });
  }
}
// dex:group group-id:revision group-label:"Apply adjustment"
// dex:explanation text:"Record a failed revision and release its permit."
class RevisionFailed implements Step<Work> {
  getStepType() { return 'RevisionFailed'; }
  execute(c: Context, w: Work): StepDecision {
    permit.publish(c, 'available');
    const stage = w.revised !== undefined ? 'save' : w.base !== undefined ? 'compute' : 'open';
    return finished.endBranch(c, w.round, { department: w.adjustment.department, status: 'failed', startedAt: w.startedAt!, finishedAt: new Date().toISOString(), stage });
  }
}
// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Publish the report after every adjustment has an outcome."
class Collect implements Step<JoinRound> {
  readonly inputCodec = joinRoundCodec;
  getStepType() { return 'Collect'; }
  waitFor(_c: Context, round: JoinRound) { return Wait.until(finished.forAllBranches(round)); }
  execute(c: Context, round: JoinRound): StepDecision {
    const result: Report = { finalBalance: balance.get(c)!, outcomes: [...finished.branchResults(c, round)] };
    report.set(c, result);
    return gracefulComplete(result);
  }
}
export class BudgetRevisionFlow implements Flow<RoundInput> {
  private readonly start = new Start();
  private readonly steps = [new Check(), new CheckFailed(), new Acquire(), new Open(), new Compute(), new Save(), new RevisionFailed(), new Collect()] as const;
  getFlowType() { return 'BudgetRevisionFlow'; }
  getSteps() { return StepList.startStep(this.start).otherSteps(...this.steps); }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [balance, report], channels: [permit, finished] }; }
}
