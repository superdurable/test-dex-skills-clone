import { Attribute, ExecuteFailure, IdReusePolicy, StepList, goTo, gracefulComplete, stringCodec, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions } from '@superdurable/dex';
import { availableStock, applyOperation, reverseOperation, type Transfer, type Stage } from './warehouse.js';

export const status = new Attribute('status', stringCodec);
export const stage = new Attribute('stage', stringCodec);
const stages: Stage[] = ['dispatch', 'remove', 'arrival', 'add'];
const reference = (ctx: Context, action: string) => `${ctx.flowId}:${ctx.flowStartedAt.toISOString()}:${action}`;
const policy = (recovery: typeof RecoverTransfer): StepOptions => ({executeMethodTimeoutMs: 10_000, executeRetry: {totalDurationMs: 3_600_000, initialIntervalMs: 1000, maximumIntervalMs: 10_000}, executeFailure: ExecuteFailure.proceedTo(recovery)});

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Check source stock before writing either warehouse."
class CheckStock implements Step<Transfer> {
  getStepType() { return 'CheckStock'; }
  getStepOptions(): StepOptions { return {executeMethodTimeoutMs:10_000, executeRetry:{totalDurationMs:3_600_000}, executeFailure:ExecuteFailure.proceedTo(CheckFailed)}; }
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> {
    status.set(ctx, 'in progress');
    if (await availableStock(t, AbortSignal.timeout(5000)) < t.quantity) { status.set(ctx, 'refused'); return gracefulComplete(); }
    return goTo(WriteDispatch, t);
  }
}
// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Record the dispatch in the source ledger."
class WriteDispatch implements Step<Transfer> {
  getStepType() {return 'WriteDispatch';} getStepOptions() {return policy(RecoverTransfer);}
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> { await applyOperation(t,'dispatch',reference(ctx,'dispatch'),AbortSignal.timeout(5000)); stage.set(ctx,'dispatch'); return goTo(RemoveStock,t); }
}
// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Remove stock from the source warehouse."
class RemoveStock implements Step<Transfer> {
  getStepType() {return 'RemoveStock';} getStepOptions() {return policy(RecoverTransfer);}
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> { await applyOperation(t,'remove',reference(ctx,'remove'),AbortSignal.timeout(5000)); stage.set(ctx,'remove'); return goTo(WriteArrival,t); }
}
// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Record the arrival in the destination ledger."
class WriteArrival implements Step<Transfer> {
  getStepType() {return 'WriteArrival';} getStepOptions() {return policy(RecoverTransfer);}
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> { await applyOperation(t,'arrival',reference(ctx,'arrival'),AbortSignal.timeout(5000)); stage.set(ctx,'arrival'); return goTo(AddStock,t); }
}
// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Add stock to the destination warehouse."
class AddStock implements Step<Transfer> {
  getStepType() {return 'AddStock';} getStepOptions() {return policy(RecoverTransfer);}
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> { await applyOperation(t,'add',reference(ctx,'add'),AbortSignal.timeout(5000)); status.set(ctx,'completed'); return gracefulComplete(); }
}
// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Record failure when the stock check cannot be completed."
class CheckFailed implements Step<Transfer> {
  getStepType() {return 'CheckFailed';}
  execute(ctx: Context): StepDecision { status.set(ctx,'failed'); return gracefulComplete(); }
}
// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Reconcile the uncertain operation and reverse effects in reverse order."
class RecoverTransfer implements Step<Transfer> {
  getStepType() {return 'RecoverTransfer';}
  getStepOptions(): StepOptions {return {executeMethodTimeoutMs:60_000,heartbeatTimeoutMs:60_000,executeRetry:{totalDurationMs:86_400_000, initialIntervalMs:1000,maximumIntervalMs:10_000},executeFailure:ExecuteFailure.proceedTo(RecoveryFailed)};}
  async execute(ctx: Context, t: Transfer): Promise<StepDecision> {
    // The next operation may have succeeded despite a timeout. Replay its exact
    // reference to establish its outcome before reversing it.
    const previous = stage.get(ctx); const next = previous ? stages.indexOf(previous as Stage)+1 : 0;
    const uncertain = stages[next];
    await applyOperation(t,uncertain,reference(ctx,uncertain),AbortSignal.timeout(5000));
    for (let i=next;i>=0;i--) await reverseOperation(t,stages[i],reference(ctx,`reverse:${stages[i]}`),AbortSignal.timeout(5000));
    status.set(ctx,'failed'); return gracefulComplete();
  }
}
// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Record failure when recovery cannot be confirmed."
class RecoveryFailed implements Step<Transfer> { getStepType(){return 'RecoveryFailed';} execute(ctx:Context):StepDecision {stage.set(ctx,'recovery-unconfirmed'); status.set(ctx,'failed');return gracefulComplete();} }
export class TransferFlow implements Flow<Transfer> {
  private readonly check=new CheckStock(); private readonly dispatch=new WriteDispatch(); private readonly remove=new RemoveStock(); private readonly arrival=new WriteArrival(); private readonly add=new AddStock(); private readonly checkFailed=new CheckFailed(); private readonly recover=new RecoverTransfer(); private readonly recoveryFailed=new RecoveryFailed();
  getFlowType(){return 'WarehouseTransfer';}
  getSteps(){return StepList.startStep(this.check).otherSteps(this.dispatch,this.remove,this.arrival,this.add,this.checkFailed,this.recover,this.recoveryFailed);}
  getPersistenceSchema():PersistenceSchema {return {attributes:[status,stage]};}
}
export { IdReusePolicy };
