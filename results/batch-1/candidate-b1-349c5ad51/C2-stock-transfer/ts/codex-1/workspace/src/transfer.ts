import { Attribute, ExecuteFailure, StepList, goTo, gracefulComplete, jsonCodec, stringCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { Warehouse, type Transfer, type Operation } from './warehouse.js';

export const status = new Attribute('status', stringCodec);
export const recovery = new Attribute('recovery', stringCodec);
const codec = jsonCodec<Transfer>({typeName:'Transfer', decode(value) {
  const v = value as Transfer;
  if (!v || typeof v.source !== 'string' || !v.source || typeof v.destination !== 'string' || !v.destination || v.source === v.destination || typeof v.product !== 'string' || !v.product || !Number.isSafeInteger(v.quantity) || v.quantity <= 0 || (v.note !== undefined && typeof v.note !== 'string')) throw new TypeError('Invalid transfer');
  return v;
}});
const hour = 3_600_000, day = 86_400_000;
const operations: Operation[] = ['dispatch','remove','arrival','add'];
const retry = (ms: number) => ({totalDurationMs:ms,initialIntervalMs:1000,maximumIntervalMs:30_000});
async function apply(w: Warehouse, t: Transfer, op: Operation, c: Context) { await w.apply(t,op,reference(c,op,'forward'),c.cancellationSignal); }
function reference(c: Context, op: Operation, direction: string): string { return JSON.stringify([c.flowId, c.flowStartedAt.toISOString(), direction, op]); }
async function undo(w: Warehouse, c: Context, t: Transfer, last: number): Promise<void> {
  // A timed-out stage may have taken effect. Replay its idempotency key first
  // to establish its outcome, then reverse it and the committed predecessors.
  await w.apply(t, operations[last], reference(c, operations[last], 'forward'), c.cancellationSignal);
  for (let i=last; i>=0; i--) await w.reverse(t, operations[i], reference(c, operations[i], 'reverse'), c.cancellationSignal);
}
// dex:group group-id:check group-label:"Check stock"
// dex:explanation text:"Check the source warehouse before any mutation."
class Check implements Step<Transfer> {
  readonly inputCodec=codec; constructor(private w: Warehouse) {} getStepType(){return 'Check';}
  getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(hour),executeFailure:ExecuteFailure.proceedTo(CheckFailed),executeDurability:'sync' as const};}
  async execute(c: Context,t: Transfer): Promise<StepDecision> { status.set(c,'in progress'); if(await this.w.available(t,c.cancellationSignal)<t.quantity){status.set(c,'refused');return gracefulComplete();} return goTo(Dispatch,t); }
}
// dex:group group-id:check group-label:"Check stock"
// dex:explanation text:"Record an unavailable stock check."
class CheckFailed implements Step<Transfer> { readonly inputCodec=codec; getStepType(){return 'CheckFailed';} execute(c:Context){status.set(c,'failed');return gracefulComplete();} }
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Write the dispatch ledger note."
class Dispatch implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'Dispatch';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(hour),executeFailure:ExecuteFailure.proceedTo(UndoDispatch),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await apply(this.w,t,'dispatch',c);return goTo(Remove,t);} }
// dex:group group-id:remove group-label:"Remove stock"
// dex:explanation text:"Remove the units from the source."
class Remove implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'Remove';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(hour),executeFailure:ExecuteFailure.proceedTo(UndoRemove),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await apply(this.w,t,'remove',c);return goTo(Arrival,t);} }
// dex:group group-id:arrival group-label:"Arrival"
// dex:explanation text:"Write the arrival ledger note."
class Arrival implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'Arrival';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(hour),executeFailure:ExecuteFailure.proceedTo(UndoArrival),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await apply(this.w,t,'arrival',c);return goTo(Add,t);} }
// dex:group group-id:add group-label:"Add stock"
// dex:explanation text:"Add the units to the destination."
class Add implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'Add';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(hour),executeFailure:ExecuteFailure.proceedTo(UndoAdd),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await apply(this.w,t,'add',c);status.set(c,'completed');return gracefulComplete();} }
// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Reverse an uncertain dispatch."
class UndoDispatch implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'UndoDispatch';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(day),executeFailure:ExecuteFailure.proceedTo(RecoveryFailed),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await undo(this.w,c,t,0);status.set(c,'failed');recovery.set(c,'restored');return gracefulComplete();} }
// dex:group group-id:remove group-label:"Remove stock"
// dex:explanation text:"Reverse the source changes."
class UndoRemove implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'UndoRemove';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(day),executeFailure:ExecuteFailure.proceedTo(RecoveryFailed),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await undo(this.w,c,t,1);status.set(c,'failed');recovery.set(c,'restored');return gracefulComplete();} }
// dex:group group-id:arrival group-label:"Arrival"
// dex:explanation text:"Reverse the arrival and source changes."
class UndoArrival implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'UndoArrival';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(day),executeFailure:ExecuteFailure.proceedTo(RecoveryFailed),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await undo(this.w,c,t,2);status.set(c,'failed');recovery.set(c,'restored');return gracefulComplete();} }
// dex:group group-id:add group-label:"Add stock"
// dex:explanation text:"Reverse the destination and source changes."
class UndoAdd implements Step<Transfer> { readonly inputCodec=codec; constructor(private w:Warehouse){} getStepType(){return 'UndoAdd';} getStepOptions(){return {executeMethodTimeoutMs:10_000,executeRetry:retry(day),executeFailure:ExecuteFailure.proceedTo(RecoveryFailed),executeDurability:'sync' as const};} async execute(c:Context,t:Transfer){await undo(this.w,c,t,3);status.set(c,'failed');recovery.set(c,'restored');return gracefulComplete();} }
// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Record that restoration could not be confirmed."
class RecoveryFailed implements Step<Transfer> { readonly inputCodec=codec; getStepType(){return 'RecoveryFailed';} execute(c:Context){status.set(c,'failed');recovery.set(c,'unconfirmed');return gracefulComplete();} }
export class TransferFlow implements Flow<Transfer> {
  private checkFailed = new CheckFailed(); private recoveryFailed = new RecoveryFailed(); private check:Check; private dispatch:Dispatch; private remove:Remove; private arrival:Arrival; private add:Add; private undoDispatch:UndoDispatch; private undoRemove:UndoRemove; private undoArrival:UndoArrival; private undoAdd:UndoAdd;
  constructor(w:Warehouse){this.check=new Check(w);this.dispatch=new Dispatch(w);this.remove=new Remove(w);this.arrival=new Arrival(w);this.add=new Add(w);this.undoDispatch=new UndoDispatch(w);this.undoRemove=new UndoRemove(w);this.undoArrival=new UndoArrival(w);this.undoAdd=new UndoAdd(w);}
  getFlowType(){return 'TransferFlow';}
  getSteps():StepList<Transfer>{return StepList.startStep(this.check).otherSteps(this.checkFailed,this.dispatch,this.remove,this.arrival,this.add,this.undoDispatch,this.undoRemove,this.undoArrival,this.undoAdd,this.recoveryFailed);}
  getPersistenceSchema():PersistenceSchema{return {attributes:[status,recovery]};}
}
