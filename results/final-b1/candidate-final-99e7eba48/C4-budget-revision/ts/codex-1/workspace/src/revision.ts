import { Attribute, Channel, ExecuteFailure, Join, StepList, StepMovement, Wait, doubleCodec, goTo, goToMany, gracefulComplete, joinRoundCodec, jsonCodec, stringCodec, type Context, type Flow, type JoinRound, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';

export interface Adjustment { department: string; amount: number; failOpen?: boolean; obsolete?: boolean; failSave?: boolean }
export interface RoundInput { initialBalance: number; adjustments: Adjustment[] }
export interface Outcome { department: string; status: 'saved'|'failed'|'withdrawn'; startedAt: string|null; finishedAt: string|null; stage?: string; balance?: number }
type Work = { adjustment: Adjustment; round: JoinRound; startedAt?: string; base?: number; revised?: number };
export const report = new Attribute('report', jsonCodec<Outcome[]>());
export const balance = new Attribute('balance', doubleCodec);
const token = new Channel('revision-token', stringCodec);
const completed = new Join('adjustments-completed', jsonCodec<Outcome>());
const stageOptions = (target: typeof RecordFailure, timeout: number): StepOptions => ({executeMethodTimeoutMs: timeout, heartbeatTimeoutMs: timeout, executeRetry: {maximumAttempts: 2, totalDurationMs: timeout * 2 + 30_000}, executeFailure: ExecuteFailure.proceedTo(target)});

// Fake functions have no external effects. The saved balance is committed in Dex.
function checkApproval(_a: Adjustment): void { /* fixed approval */ }
function openDraft(a: Adjustment, current: number): number { if (a.failOpen) throw new Error('fake open failure'); return current; }
function compute(a: Adjustment, base: number): number | null { return a.obsolete ? null : base + a.amount; }
function saveSheet(a: Adjustment, revised: number): number { if (a.failSave) throw new Error('fake save failure'); return revised; }

// dex:group group-id:round group-label:"Revision round"
// dex:explanation text:"Start one approval check per department and wait for all outcomes."
class BeginRound implements Step<RoundInput> {
 getStepType() { return 'BeginRound'; }
 execute(c: Context, input: RoundInput): StepDecision {
  balance.set(c, input.initialBalance);
  if (!input.adjustments.length) { report.set(c, []); return gracefulComplete([]); }
  token.publish(c, 'available');
  return goToMany(...completed.fork(c, input.adjustments.map(adjustment => (round: JoinRound) => StepMovement.of(CheckApproval, {adjustment, round})), round => StepMovement.of(CollectReport, round)));
 }
}
// dex:group group-id:approval group-label:"Approval checks"
// dex:explanation text:"Check each department independently before it enters the shared revision."
class CheckApproval implements Step<Work> {
 getStepType() { return 'CheckApproval'; }
 getStepOptions(): StepOptions { return stageOptions(RecordApprovalFailure, 4 * 60 * 60_000); }
 execute(_c: Context, w: Work): StepDecision { checkApproval(w.adjustment); return goTo(EnterRevision, w); }
}
// dex:group group-id:approval group-label:"Approval checks"
// dex:explanation text:"Record an exhausted approval check without holding the revision token."
class RecordApprovalFailure implements Step<Work> {
 getStepType() { return 'RecordApprovalFailure'; }
 execute(c: Context, w: Work): StepDecision { return completed.endBranch(c, w.round, {department:w.adjustment.department,status:'failed',startedAt:null,finishedAt:null,stage:'approval'}); }
}
// dex:group group-id:revision group-label:"Shared revision"
// dex:explanation text:"Acquire the sole token and hand it to the revision stages."
class EnterRevision implements Step<Work> {
 getStepType() { return 'EnterRevision'; }
 waitFor(): Wait { return Wait.until(token.forOne()); }
 getStepOptions(): StepOptions { return {executeFailure: ExecuteFailure.proceedTo(RecordFailure)}; }
 execute(c: Context, w: Work): StepDecision { return goTo(OpenDraft, {...w, startedAt:new Date().toISOString()}); }
}
// dex:group group-id:revision group-label:"Shared revision"
// dex:explanation text:"Open a draft from the last committed balance."
class OpenDraft implements Step<Work> {
 getStepType() { return 'OpenDraft'; }
 getStepOptions(): StepOptions { return stageOptions(RecordFailure, 60_000); }
 execute(c: Context, w: Work): StepDecision { return goTo(ComputeFigures, {...w, base:openDraft(w.adjustment, balance.get(c))}); }
}
// dex:group group-id:revision group-label:"Shared revision"
// dex:explanation text:"Compute the revised balance or release the token for an obsolete adjustment."
class ComputeFigures implements Step<Work> {
 getStepType() { return 'ComputeFigures'; }
 getStepOptions(): StepOptions { return stageOptions(RecordFailure, 10 * 60_000); }
 execute(c: Context, w: Work): StepDecision {
  const revised = compute(w.adjustment, w.base!);
  if (revised === null) { token.publish(c, 'available'); return completed.endBranch(c, w.round, {department:w.adjustment.department,status:'withdrawn',startedAt:w.startedAt!,finishedAt:new Date().toISOString()}); }
  return goTo(SaveSheet, {...w, revised});
 }
}
// dex:group group-id:revision group-label:"Shared revision"
// dex:explanation text:"Save the computed figures and release the shared revision."
class SaveSheet implements Step<Work> {
 getStepType() { return 'SaveSheet'; }
 getStepOptions(): StepOptions { return stageOptions(RecordFailure, 60_000); }
 execute(c: Context, w: Work): StepDecision {
  const revised = saveSheet(w.adjustment, w.revised!); balance.set(c, revised); token.publish(c, 'available');
  return completed.endBranch(c, w.round, {department:w.adjustment.department,status:'saved',startedAt:w.startedAt!,finishedAt:new Date().toISOString(),balance:revised});
 }
}
// dex:group group-id:revision group-label:"Shared revision"
// dex:explanation text:"Record a failed adjustment and return the token for other departments."
class RecordFailure implements Step<Work> {
 getStepType() { return 'RecordFailure'; }
 execute(c: Context, w: Work): StepDecision {
  token.publish(c, 'available');
  return completed.endBranch(c, w.round, {department:w.adjustment.department,status:'failed',startedAt:w.startedAt ?? new Date().toISOString(),finishedAt:new Date().toISOString(),stage:w.revised !== undefined ? 'save' : w.base !== undefined ? 'compute' : 'open'});
 }
}
// dex:group group-id:round group-label:"Revision round"
// dex:explanation text:"Publish the final report after every department has an outcome."
class CollectReport implements Step<JoinRound> {
 readonly inputCodec = joinRoundCodec;
 getStepType() { return 'CollectReport'; }
 waitFor(_c: Context, round: JoinRound): Wait { return Wait.until(completed.forAllBranches(round)); }
 execute(c: Context, round: JoinRound): StepDecision { const results = [...completed.branchResults(c, round)]; report.set(c, results); return gracefulComplete(results); }
}
export class RevisionRound implements Flow<RoundInput> {
 private readonly begin = new BeginRound(); private readonly check = new CheckApproval(); private readonly approvalFailure = new RecordApprovalFailure(); private readonly enter = new EnterRevision(); private readonly open = new OpenDraft(); private readonly compute = new ComputeFigures(); private readonly save = new SaveSheet(); private readonly failure = new RecordFailure(); private readonly collect = new CollectReport();
 getFlowType() { return 'RevisionRound'; }
 getSteps() { return StepList.startStep(this.begin).otherSteps(this.check,this.approvalFailure,this.enter,this.open,this.compute,this.save,this.failure,this.collect); }
 getPersistenceSchema(): PersistenceSchema { return {attributes:[balance,report],channels:[token,completed]}; }
}
