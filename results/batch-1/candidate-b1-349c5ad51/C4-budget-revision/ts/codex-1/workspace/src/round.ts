import { Attribute, Channel, ExecuteFailure, Join, StepList, StepMovement, Wait, goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, stringCodec, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Adjustment { department: string; amount: number; failOpen?: boolean; obsolete?: boolean; failSave?: boolean }
export interface RoundInput { initialBalance: number; adjustments: Adjustment[] }
interface Branch { adjustment: Adjustment; round: JoinRound; startedAt?: string; revisedBalance?: number; outcome?: 'saved' | 'failed' | 'withdrawn'; stage?: string }
export interface Outcome { department: string; outcome: 'saved' | 'failed' | 'withdrawn'; startedAt: string; finishedAt: string; stage?: string }
export interface Report { outcomes: Outcome[]; finalBalance: number }
const token = new Channel('revision-token', stringCodec);
const completed = new Join<Outcome>('adjustments-completed', jsonCodec<Outcome>());
export const balance = new Attribute('balance', jsonCodec<number>());
export const report = new Attribute('report', jsonCodec<Report>());

// The service functions are deliberately deterministic stand-ins for external calls.
async function checkDepartment(_a: Adjustment): Promise<void> { return; }
async function openDraft(a: Adjustment): Promise<void> { if (a.failOpen) throw new Error('fake open failure'); }
async function compute(a: Adjustment, current: number): Promise<{obsolete: boolean; revised: number}> { return { obsolete: !!a.obsolete, revised: current + a.amount }; }
async function saveSheet(a: Adjustment): Promise<void> { if (a.failSave) throw new Error('fake save failure'); }

// dex:group group-id:setup group-label:"Start round"
// dex:explanation text:"Start all department checks and seed the spreadsheet token."
class Start implements Step<RoundInput> {
 getStepType() { return 'Start'; }
 execute(ctx: Context, input: RoundInput): StepDecision {
  balance.set(ctx, input.initialBalance); token.publish(ctx, 'token');
  return goToMany(...completed.fork(ctx, input.adjustments.map(adjustment => (round: JoinRound) => StepMovement.of(Check, {adjustment, round})), round => StepMovement.of(AwaitAll, round)));
 }
}
// dex:group group-id:checks group-label:"Department checks"
// dex:explanation text:"Check each department independently before it enters the revision queue."
class Check implements Step<Branch> {
 getStepType() { return 'Check'; }
 getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 4 * 60 * 60_000, executeRetry: {maximumAttempts: 2}, executeFailure: ExecuteFailure.proceedTo(CheckFailed) }; }
 async execute(_ctx: Context, b: Branch): Promise<StepDecision> { await checkDepartment(b.adjustment); return goTo(Enter, b); }
}
// dex:group group-id:checks group-label:"Department checks"
// dex:explanation text:"Record a check that exhausted its attempts without taking the token."
class CheckFailed implements Step<Branch> {
 getStepType() { return 'CheckFailed'; }
 execute(ctx: Context, b: Branch): StepDecision { const t = ctx.firstAttemptAt.toISOString(); return completed.endBranch(ctx, b.round, {department:b.adjustment.department, outcome:'failed', startedAt:t, finishedAt:t, stage:'check'}); }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Take the single token before opening a draft."
class Enter implements Step<Branch> {
 getStepType() { return 'Enter'; }
 getStepOptions(): StepOptions { return {executeFailure: ExecuteFailure.proceedTo(ReleaseFailed)}; }
 waitFor(): Wait { return Wait.until(token.forOne()); }
 execute(_ctx: Context, b: Branch): StepDecision { return goTo(Begin, b); }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Record when the adjustment enters the protected revision."
class Begin implements Step<Branch> {
 getStepType() { return 'Begin'; }
 getStepOptions(): StepOptions { return {executeFailure:ExecuteFailure.proceedTo(ReleaseFailed)}; }
 execute(ctx:Context,b:Branch):StepDecision { return goTo(Open,{...b,startedAt:ctx.firstAttemptAt.toISOString()}); }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Open a draft with its own two-attempt retry boundary."
class Open implements Step<Branch> {
 getStepType() { return 'Open'; }
 getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 60_000, executeRetry:{maximumAttempts:2}, executeFailure:ExecuteFailure.proceedTo(OpenFailed)}; }
 async execute(ctx: Context, b: Branch): Promise<StepDecision> { await openDraft(b.adjustment); return goTo(Compute, b); }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Compute from the last saved balance and detect obsolete adjustments."
class Compute implements Step<Branch> {
 getStepType() { return 'Compute'; }
 getStepOptions(): StepOptions { return {executeMethodTimeoutMs: 30 * 60_000, heartbeatTimeoutMs: 30 * 60_000, executeRetry:{maximumAttempts:2}, executeFailure:ExecuteFailure.proceedTo(ComputeFailed)}; }
 async execute(ctx: Context, b: Branch): Promise<StepDecision> {
  const result = await compute(b.adjustment, balance.get(ctx)!);
  if (result.obsolete) return goTo(Finish, {...b, outcome:'withdrawn'});
  return goTo(Save, {...b, revisedBalance:result.revised});
 }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Save the computed sheet without repeating the computation on retry."
class Save implements Step<Branch> {
 getStepType() { return 'Save'; }
 getStepOptions(): StepOptions { return {executeMethodTimeoutMs:60_000, executeRetry:{maximumAttempts:2}, executeFailure:ExecuteFailure.proceedTo(SaveFailed)}; }
 async execute(ctx: Context, b: Branch): Promise<StepDecision> { await saveSheet(b.adjustment); balance.set(ctx, b.revisedBalance!); return goTo(Finish, {...b, outcome:'saved'}); }
}
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Record a failed draft opening and release the token."
class OpenFailed implements Step<Branch> { getStepType(){return 'OpenFailed';} execute(ctx:Context,b:Branch):StepDecision { return goTo(Finish,{...b, startedAt:b.startedAt,outcome:'failed',stage:'open'}); } }
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Record a failed computation and release the token."
class ComputeFailed implements Step<Branch> { getStepType(){return 'ComputeFailed';} execute(_ctx:Context,b:Branch):StepDecision { return goTo(Finish,{...b,outcome:'failed',stage:'compute'}); } }
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Record a failed save and release the token."
class SaveFailed implements Step<Branch> { getStepType(){return 'SaveFailed';} execute(_ctx:Context,b:Branch):StepDecision { return goTo(Finish,{...b,outcome:'failed',stage:'save'}); } }
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Recover the token if its handoff fails."
class ReleaseFailed implements Step<Branch> { getStepType(){return 'ReleaseFailed';} execute(ctx:Context,b:Branch):StepDecision { return goTo(Finish,{...b,startedAt:ctx.firstAttemptAt.toISOString(),outcome:'failed',stage:'handoff'}); } }
// dex:group group-id:revision group-label:"Serialized revision"
// dex:explanation text:"Release the token and report this branch exactly once."
class Finish implements Step<Branch> {
 getStepType() { return 'Finish'; }
 execute(ctx:Context,b:Branch):StepDecision {
  token.publish(ctx,'token');
  return completed.endBranch(ctx,b.round,{department:b.adjustment.department,outcome:b.outcome!,startedAt:b.startedAt!,finishedAt:ctx.firstAttemptAt.toISOString(),...(b.stage ? {stage:b.stage}: {})});
 }
}
// dex:group group-id:report group-label:"Round report"
// dex:explanation text:"Wait for every adjustment and retain the finance report."
class AwaitAll implements Step<JoinRound> {
 readonly inputCodec = joinRoundCodec;
 getStepType() { return 'AwaitAll'; }
 waitFor(_ctx:Context, round:JoinRound):Wait { return Wait.until(completed.forAllBranches(round)); }
 execute(ctx:Context,round:JoinRound):StepDecision { const result = {outcomes:[...completed.branchResults(ctx,round)],finalBalance:balance.get(ctx)!}; report.set(ctx,result); return gracefulComplete(result); }
}
export class BudgetRound implements Flow<RoundInput> {
 private readonly start = new Start(); private readonly check = new Check(); private readonly checkFailed = new CheckFailed(); private readonly enter = new Enter(); private readonly begin = new Begin(); private readonly open = new Open(); private readonly compute = new Compute(); private readonly save = new Save(); private readonly openFailed = new OpenFailed(); private readonly computeFailed = new ComputeFailed(); private readonly saveFailed = new SaveFailed(); private readonly releaseFailed = new ReleaseFailed(); private readonly finish = new Finish(); private readonly awaitAll = new AwaitAll();
 getFlowType() { return 'BudgetRound'; }
 getSteps(): StepList<RoundInput> { return StepList.startStep(this.start).otherSteps(this.check,this.checkFailed,this.enter,this.begin,this.open,this.compute,this.save,this.openFailed,this.computeFailed,this.saveFailed,this.releaseFailed,this.finish,this.awaitAll); }
 getPersistenceSchema():PersistenceSchema { return {attributes:[balance,report],channels:[token,completed]}; }
}
